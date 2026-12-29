/**
 * Opt-in live GitHub recovery probe for reviewed publication (issue 33).
 *
 * Skipped unless SANDCASTLE_LIVE_GITHUB_REPO, SANDCASTLE_LIVE_GITHUB_ACCOUNT,
 * SANDCASTLE_LIVE_GITHUB_ISSUE and SANDCASTLE_LIVE_GITHUB_TOKEN are all set.
 * Each case pushes a throwaway branch and may open a draft PR in that
 * repository; every probe PR is closed unmerged and every probe branch deleted.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createOrchestrationChangeRequestRegistrar } from "./MultiProjectCoworkFactory.js";
import { MultiProjectJournal } from "./MultiProjectJournal.js";
import {
  parseOrchestrationCatalog,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import {
  createNativeChangeRequestPublisher,
  defaultNativePublisherTransport,
  type NativePublisherTransport,
} from "./OrchestrationNativePublisher.js";
import type { NativePublicationTarget } from "./OrchestrationNativePublication.js";
import { defaultWorkspaceConfiguration } from "./OrchestrationWorkspace.js";
import { workspaceDiscoverySourceSchema } from "./OrchestrationWorkspaceContract.js";

const repository = process.env.SANDCASTLE_LIVE_GITHUB_REPO ?? "";
const account = process.env.SANDCASTLE_LIVE_GITHUB_ACCOUNT ?? "";
const issue = process.env.SANDCASTLE_LIVE_GITHUB_ISSUE ?? "";
const token = process.env.SANDCASTLE_LIVE_GITHUB_TOKEN ?? "";
const enabled = !!(repository && account && issue && token);
const run = randomUUID().slice(0, 8);
const remote = `https://github.com/${repository}.git`;
const branches: string[] = [];
const folders: string[] = [];
let verified = false;

const api = async (
  suffix: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(
    `https://api.github.com/repos/${repository}${suffix}`,
    {
      method,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    },
  );
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};
const owner = () => repository.split("/")[0]!;
const pullsFor = async (branch: string) => {
  const result = await api(
    `/pulls?state=all&head=${encodeURIComponent(`${owner()}:${branch}`)}&per_page=100`,
  );
  expect(result.status).toBe(200);
  return result.body as {
    number: number;
    state: string;
    draft: boolean;
    title: string;
    body: string;
    user: { login: string };
    head: { ref: string; sha: string };
    base: { ref: string };
    merged_at: string | null;
  }[];
};
const remoteHead = async (branch: string) => {
  const result = await api(
    `/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
  );
  if (result.status === 404) return undefined;
  expect(result.status).toBe(200);
  return (result.body as { object: { sha: string } }).object.sha;
};
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
/** Create-only out-of-band push, standing in for a stranded or foreign writer. */
const outOfBandPush = (cwd: string, revision: string, branch: string) => {
  try {
    // The credential travels in the environment, never argv or error text.
    execFileSync(
      "git",
      [
        "push",
        "--porcelain",
        "--no-verify",
        `--force-with-lease=refs/heads/${branch}:`,
        remote,
        `${revision}:refs/heads/${branch}`,
      ],
      {
        cwd,
        stdio: "ignore",
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        },
      },
    );
  } catch {
    throw new Error(`Out-of-band probe push to ${branch} failed`);
  }
};
const cleanup = async (branch: string) => {
  for (const pr of await pullsFor(branch)) {
    expect(pr.merged_at).toBeNull();
    if (pr.state === "open")
      expect(
        (await api(`/pulls/${pr.number}`, "PATCH", { state: "closed" })).status,
      ).toBe(200);
  }
  if ((await remoteHead(branch)) !== undefined)
    expect(
      (
        await api(
          `/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
          "DELETE",
        )
      ).status,
    ).toBe(204);
  expect((await pullsFor(branch)).filter((pr) => pr.state === "open")).toEqual(
    [],
  );
  expect(await remoteHead(branch)).toBeUndefined();
};

const modes = [
  "pr-before-store",
  "pr-after-store",
  "push-after-store",
  "push-before-store",
  "stranded-lands",
  "changed-branch",
] as const;
type Mode = (typeof modes)[number];

/** Exact real-provider effects per case: attempts are counted before the call. */
const once = { pushAttempts: 1, pushes: 1, postAttempts: 1, posts: 1 };
const expected: Record<Mode, typeof once> = {
  "pr-before-store": { pushAttempts: 1, pushes: 1, postAttempts: 0, posts: 0 },
  "pr-after-store": once,
  "push-after-store": once,
  "push-before-store": once,
  "stranded-lands": { pushAttempts: 0, pushes: 0, postAttempts: 1, posts: 1 },
  "changed-branch": { pushAttempts: 0, pushes: 0, postAttempts: 0, posts: 0 },
};

async function probe(mode: Mode) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "sandcastle-live-"));
  folders.push(folder);
  const root = path.join(folder, "repository");
  fs.mkdirSync(root);
  const branch = `sandcastle-live-33/${run}-${mode}`;
  branches.push(branch);
  gitIn(root, "init", "--quiet");
  gitIn(root, "fetch", "--quiet", "--depth=1", remote, "main");
  const base = gitIn(root, "rev-parse", "FETCH_HEAD");
  const commitOn = (parent: string, name: string) => {
    gitIn(root, "checkout", "--quiet", "--detach", parent);
    fs.mkdirSync(path.join(root, "live-probe"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "live-probe", `${run}-${name}.txt`),
      `${run} ${name}\n`,
    );
    gitIn(root, "add", "live-probe");
    gitIn(
      root,
      "-c",
      "user.name=Sandcastle live probe",
      "-c",
      "user.email=sandcastle-live-probe@users.noreply.github.com",
      "commit",
      "--quiet",
      "-m",
      `Live recovery probe ${run} ${name}`,
    );
    return gitIn(root, "rev-parse", "HEAD");
  };
  const revision = commitOn(base, mode);
  const foreign = commitOn(base, `${mode}-foreign`);
  gitIn(root, "update-ref", `refs/heads/${branch}`, revision);

  const configuration = defaultWorkspaceConfiguration();
  const hub = { kind: "github" as const, repository };
  const source = workspaceDiscoverySourceSchema.parse({
    id: "live",
    projectId: "live",
    hub,
    selector: { assignedTo: account },
    authentication: {
      kind: "github-cli",
      account,
      allowedAccounts: [account],
    },
  });
  configuration.projects = [
    { id: "live", mode: "individual", repositoryRoot: root, hub },
  ];
  configuration.discovery = [source];
  configuration.focus.mode = "execute";
  configuration.focus.projectIds = ["live"];
  configuration.focus.permissions = [
    { projectId: "live", action: "publish-pr" },
  ];
  configuration.runtime.changeRequests = [
    { sourceId: source.id, targetBranch: "main", draft: true },
  ];
  const target: NativePublicationTarget = {
    source,
    headBranch: branch,
    targetBranch: "main",
    draft: true,
  };
  const task = {
    id: `live-${mode}`,
    projectId: "live",
    title: `Sandcastle live recovery probe ${run} ${mode} (throwaway, not for merge)`,
    brief: "Live GitHub recovery probe",
    branch,
    baseBranch: "main",
    scopes: ["live-probe"],
    dependsOn: [],
    requiresContracts: [],
    providesContracts: [],
    acceptance: [{ label: "probe", command: "live-probe" }],
    labels: [],
  };
  const request: OrchestrationWorkerRequest = {
    invocation: `live-${run}-${mode}`,
    intent: "live-probe",
    stage: "verify",
    project: { id: "live", repositoryRoot: root },
    task: {
      ...task,
      sourceItem: {
        provider: "github",
        id: issue,
        url: `https://github.com/${repository}/issues/${issue}`,
        cause: {
          recordKey: `live-${run}`,
          recordVersion: 1,
          recordDigest: "0".repeat(64),
        },
      },
    },
    revision,
    baseRevision: base,
    artifacts: {},
    contracts: {},
    failures: [],
  };
  const catalog = parseOrchestrationCatalog({
    id: `live-${run}-${mode}`,
    projects: [{ id: "live", mode: "individual", repositoryRoot: root, hub }],
    tasks: [task],
    maxConcurrency: 1,
    maxRounds: 1,
    maxRepairAttempts: 0,
    invocationTimeoutMs: 30000,
  });

  const counts = { pushAttempts: 0, pushes: 0, postAttempts: 0, posts: 0 };
  let crash: (() => never) | undefined;
  let createdPull: number | undefined;
  const transport: Partial<NativePublisherTransport> = {
    githubEnvironment: async () => ({
      ...process.env,
      GH_HOST: "github.com",
      GH_TOKEN: token,
    }),
    async git(command) {
      if (command.args.includes("push")) {
        if (
          crash &&
          ["push-before-store", "stranded-lands", "changed-branch"].includes(
            mode,
          )
        )
          crash();
        counts.pushAttempts++;
        const output = await defaultNativePublisherTransport.git(command);
        counts.pushes++;
        if (crash && mode === "push-after-store") crash();
        return output;
      }
      return defaultNativePublisherTransport.git(command);
    },
    async http(request) {
      if (request.method === "POST" && request.url.endsWith("/pulls")) {
        if (crash && mode === "pr-before-store") crash();
        counts.postAttempts++;
        const response = await defaultNativePublisherTransport.http(request);
        counts.posts++;
        createdPull = (response.body as { number?: number }).number;
        if (crash && mode === "pr-after-store") crash();
        return response;
      }
      return defaultNativePublisherTransport.http(request);
    },
  };
  const publisher = createNativeChangeRequestPublisher({
    configuration,
    target,
    transport,
  });
  const filename = path.join(folder, "journal.sqlite");
  const register = (
    journal: MultiProjectJournal,
    lease: { owner: string; fence: number },
  ) =>
    createOrchestrationChangeRequestRegistrar(
      { runId: catalog.id, journal, lease },
      publisher,
    )(request, new AbortController().signal);

  // First attempt: the host process dies at the injected point. No journal
  // write after the crash can land, and its lease is left to expire.
  const crashed = new MultiProjectJournal(filename);
  const lease = crashed.claim(600_000);
  crashed.initialize(catalog, lease);
  crash = () => {
    crash = undefined;
    crashed.renew(lease, 100);
    crashed.close();
    throw new Error(`Injected host crash: ${mode}`);
  };
  await expect(register(crashed, lease)).rejects.toThrow();
  expect(crash).toBeUndefined();
  const afterCrash = { ...counts };
  if (mode === "stranded-lands") outOfBandPush(root, revision, branch);
  if (mode === "changed-branch") outOfBandPush(root, foreign, branch);
  await new Promise((resolve) => setTimeout(resolve, 300));

  // Recovery: a fresh process reopens the durable journal under a new lease.
  const journal = new MultiProjectJournal(filename);
  try {
    const recovery = journal.claim(600_000);
    const held = ["pr-before-store", "changed-branch"].includes(mode);
    const outcomes: string[] = [];
    let registered:
      | { state: "registered"; pullRequest: number; revision: string }
      | undefined;
    for (let attempt = 0; attempt < (held ? 2 : 8); attempt++) {
      const outcome = await register(journal, recovery);
      outcomes.push(`${outcome.state}: ${outcome.evidence}`);
      if (outcome.state === "registered") {
        registered = outcome as typeof registered;
        break;
      }
      // The issue timeline cross-reference is asynchronous; held evidence must
      // stay held without any new push or PR creation while it appears.
      expect(counts.postAttempts).toBeLessThanOrEqual(1);
      expect(counts.pushAttempts).toBeLessThanOrEqual(1);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    const pulls = await pullsFor(branch);
    const head = await remoteHead(branch);
    const evidence = {
      mode,
      branch,
      revision,
      foreign,
      base,
      outcomes,
      counts: { ...counts },
      afterCrash,
      createdPull,
      remoteHead: head,
      pulls: pulls.map((pr) => ({
        number: pr.number,
        state: pr.state,
        draft: pr.draft,
        head: pr.head.sha,
        base: pr.base.ref,
        user: pr.user.login,
      })),
    };
    console.log(`LIVE-EVIDENCE ${JSON.stringify(evidence)}`);
    if (held) {
      expect(outcomes.every((state) => state.startsWith("unknown:"))).toBe(
        true,
      );
      expect(counts).toEqual(expected[mode]);
      expect(pulls).toEqual([]);
      expect(head).toBe(mode === "changed-branch" ? foreign : revision);
      return evidence;
    }
    expect(registered).toBeDefined();
    expect(counts).toEqual(expected[mode]);
    expect(head).toBe(revision);
    expect(pulls).toHaveLength(1);
    const pr = pulls[0]!;
    if (mode === "pr-after-store")
      expect(registered!.pullRequest).toBe(createdPull);
    expect(registered!.pullRequest).toBe(pr.number);
    expect(registered!.revision).toBe(revision);
    expect(pr).toMatchObject({
      state: "open",
      draft: true,
      title: task.title,
      user: { login: account },
      head: { ref: branch, sha: revision },
      base: { ref: "main" },
    });
    expect(pr.body).toContain(
      `Refs https://github.com/${repository}/issues/${issue}`,
    );
    expect(pr.body).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b/i);
    // A further recovery stays idempotent: no new push or PR creation.
    expect(await register(journal, recovery)).toMatchObject({
      state: "registered",
      pullRequest: pr.number,
    });
    expect(counts).toEqual(evidence.counts);
    return evidence;
  } finally {
    journal.close();
  }
}

describe.skipIf(!enabled)("live GitHub reviewed-publication recovery", () => {
  afterAll(async () => {
    const failures: unknown[] = [];
    for (const branch of branches)
      await cleanup(branch).catch((error) => failures.push(error));
    for (const folder of folders)
      fs.rmSync(folder, { recursive: true, force: true });
    expect(failures).toEqual([]);
  }, 300_000);
  it("authenticates as the expected account with push access before any write", async () => {
    const user = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    expect(user.status).toBe(200);
    expect(((await user.json()) as { login: string }).login).toBe(account);
    const repo = await api("");
    expect(repo.status).toBe(200);
    expect(
      (repo.body as { permissions?: { push?: boolean } }).permissions?.push,
    ).toBe(true);
    verified = true;
  });
  it.each(modes)(
    "recovers or holds after a crash at %s without a duplicate push or PR",
    async (mode) => {
      if (!verified) throw new Error("Live identity preflight did not pass");
      const branch = `sandcastle-live-33/${run}-${mode}`;
      try {
        await probe(mode);
      } finally {
        await cleanup(branch);
      }
    },
    300_000,
  );
});
