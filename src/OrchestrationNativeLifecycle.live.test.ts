/**
 * Opt-in live serial lifecycle demonstration (issue 32).
 *
 * Skipped unless SANDCASTLE_LIVE_GITHUB_REPO, SANDCASTLE_LIVE_GITHUB_ACCOUNT,
 * SANDCASTLE_LIVE_GITHUB_ISSUE and SANDCASTLE_LIVE_GITHUB_TOKEN are all set.
 * Live: issue reads, the stock publisher's branch push and draft PR create, and
 * PR readiness reads. Injected: planning, implementation and review model calls
 * (no Copilot runs). A guard aborts any other write before it is sent; only the
 * cleanup below may close probe PRs unmerged and delete probe branches.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runLocalOrchestrationPass } from "./LocalOrchestrationService.js";
import { MultiProjectJournal } from "./MultiProjectJournal.js";
import {
  digest,
  publicationReadinessKey,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import {
  createOrchestrationGithubReadTransport,
  type OrchestrationDiscoveryTransport,
} from "./OrchestrationDiscovery.js";
import * as githubAccount from "./OrchestrationGithubAccount.js";
import {
  githubWorkflowTransport,
  type GithubWorkflowTransport,
} from "./OrchestrationGithubWorkflow.js";
import { readNativeDispatchBinding } from "./OrchestrationNativeDispatch.js";
import * as nativePublisher from "./OrchestrationNativePublisher.js";
import { runWorkspacePrWorker } from "./OrchestrationPrWorker.js";
import {
  OrchestrationWorkspaceStore,
  initializeWorkspace,
  updateWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import { createWorkspaceNativeTick } from "./OrchestrationWorkspaceHost.js";
import type { run } from "./run.js";

const repository = process.env.SANDCASTLE_LIVE_GITHUB_REPO ?? "";
const account = process.env.SANDCASTLE_LIVE_GITHUB_ACCOUNT ?? "";
const issue = process.env.SANDCASTLE_LIVE_GITHUB_ISSUE ?? "";
const token = process.env.SANDCASTLE_LIVE_GITHUB_TOKEN ?? "";
const enabled = !!(repository && account && issue && token);
const runId = randomUUID().slice(0, 8);
const probePrefix = `live-probe/issue-${issue}-${runId}`;
const remote = `https://github.com/${repository}.git`;
const folders: string[] = [];
const blocked: string[] = [];

// Copilot CLI probes are answered locally; the model runner is never reached.
vi.mock("./run.js", () => ({
  run: vi.fn(async () => {
    throw new Error("Live probe never launches a Copilot worker");
  }),
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((command, args, options, callback) => {
      if (command === "copilot")
        callback(
          null,
          args[0] === "--version"
            ? "GitHub Copilot CLI 1.0.106."
            : "--agent --model --plugin-dir --max-ai-credits --max-autopilot-continues --available-tools --allow-tool --deny-tool --disable-builtin-mcps --disable-mcp-server --no-custom-instructions --no-auto-update --no-ask-user --disallow-temp-dir --sync-session",
        );
      else actual.execFile(command, args, options, callback);
    }),
  };
});

const api = async (suffix: string, method = "GET", body?: unknown) => {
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
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as unknown) : null,
  };
};
type Pull = {
  number: number;
  state: string;
  draft: boolean;
  body: string | null;
  user: { login: string };
  head: { ref: string; sha: string };
  base: { ref: string };
  merged_at: string | null;
};
const probePulls = async () => {
  const result = await api(
    "/pulls?state=all&per_page=100&sort=created&direction=desc",
  );
  expect(result.status).toBe(200);
  return (result.body as Pull[]).filter((pr) =>
    pr.head.ref.startsWith(`${probePrefix}-`),
  );
};
const probeRefs = async () => {
  const result = await api(`/git/matching-refs/heads/${probePrefix}-`);
  expect(result.status).toBe(200);
  return (result.body as { ref: string; object: { sha: string } }[]).map(
    (entry) => ({
      branch: entry.ref.replace(/^refs\/heads\//, ""),
      sha: entry.object.sha,
    }),
  );
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
const reject = (what: string): never => {
  blocked.push(what);
  throw new Error(`Live probe guard aborted unauthorized ${what}`);
};
const isProbe = (branch: unknown) =>
  typeof branch === "string" && branch.startsWith(`${probePrefix}-`);

/** Real provider transports; only reads, the probe push and a draft PR pass. */
const guardedPublisherTransport: Pick<
  nativePublisher.NativePublisherTransport,
  "git" | "http"
> = {
  git: (command) => {
    const [verb] = command.args.filter(
      (arg, index, all) => !arg.startsWith("-") && all[index - 1] !== "-c",
    );
    if (verb === "push") {
      const destination = command.args.at(-1) ?? "";
      if (!isProbe(destination.split(":refs/heads/")[1]))
        reject(`push ${destination}`);
    } else if (
      !["check-ref-format", "ls-remote", "config", "rev-parse"].includes(
        verb ?? "",
      ) ||
      (verb === "ls-remote" && !command.args.includes("--get-url"))
    )
      reject(`git ${verb}`);
    return nativePublisher.defaultNativePublisherTransport.git(command);
  },
  http: (request) => {
    const body = request.body as
      | { draft?: unknown; head?: unknown; base?: unknown }
      | undefined;
    if (
      request.method !== "GET" &&
      !(
        request.method === "POST" &&
        request.url === `https://api.github.com/repos/${repository}/pulls` &&
        body?.draft === true &&
        body.base === "main" &&
        isProbe(body.head)
      )
    )
      reject(`${request.method} ${request.url}`);
    return nativePublisher.defaultNativePublisherTransport.http(request);
  },
};
const readOnlyWorkflow: GithubWorkflowTransport = (
  endpoint,
  method,
  body,
  signal,
  authentication,
) =>
  method === "GET"
    ? githubWorkflowTransport(endpoint, method, body, signal, authentication)
    : reject(`${method} ${endpoint}`);
const workflowRequests: { endpoint: string; method: string }[] = [];
const recordedWorkflow: GithubWorkflowTransport = (
  endpoint,
  method,
  ...rest
) => {
  workflowRequests.push({ endpoint, method });
  return readOnlyWorkflow(endpoint, method, ...rest);
};

afterAll(async () => {
  if (!enabled) return;
  const evidence: Record<string, unknown> = { runId, probePrefix, blocked };
  try {
    const pulls = await probePulls();
    for (const pr of pulls) {
      expect(pr.merged_at).toBeNull();
      if (pr.state === "open")
        expect(
          (await api(`/pulls/${pr.number}`, "PATCH", { state: "closed" }))
            .status,
        ).toBe(200);
    }
    for (const { branch } of await probeRefs())
      expect(
        (
          await api(
            `/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
            "DELETE",
          )
        ).status,
      ).toBe(204);
    const after = await probePulls();
    evidence.cleanup = {
      pulls: after.map((pr) => ({
        number: pr.number,
        state: pr.state,
        merged: pr.merged_at !== null,
        head: pr.head.ref,
      })),
      remainingRefs: await probeRefs(),
    };
    expect(after.every((pr) => pr.state === "closed" && !pr.merged_at)).toBe(
      true,
    );
    expect(await probeRefs()).toEqual([]);
    const runs = await api(
      `/actions/runs?created=>=${new Date(Date.now() - 3_600_000).toISOString().slice(0, 10)}&per_page=100`,
    );
    expect(runs.status).toBe(200);
    evidence.actionsRuns = (
      runs.body as { workflow_runs: { head_branch: string; id: number }[] }
    ).workflow_runs
      .filter((entry) => entry.head_branch?.startsWith(`${probePrefix}-`))
      .map((entry) => entry.id);
  } finally {
    console.log(`LIVE-EVIDENCE ${JSON.stringify(evidence)}`);
    for (const folder of folders)
      fs.rmSync(folder, { recursive: true, force: true });
  }
}, 180_000);

async function liveWorkspace(scenario: "on" | "off") {
  const directory = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "native-lifecycle-live-")),
  );
  folders.push(directory);
  const repositoryRoot = path.join(directory, "repository");
  execFileSync(
    "git",
    [
      "clone",
      "--quiet",
      "--single-branch",
      "--branch",
      "main",
      remote,
      repositoryRoot,
    ],
    { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: "ignore" },
  );
  const filename = path.join(directory, "workspace.sqlite");
  const store = new OrchestrationWorkspaceStore(filename);
  initializeWorkspace(store);
  const phaseDefinitions = (
    ["specify", "plan", "decompose", "implement", "review", "fix"] as const
  ).map((stage) => {
    const body = `---\nname: devsquad.${stage}\n---\nLive probe definition; model calls are injected.\n`;
    const definitionPath = path.join(directory, `${stage}.agent.md`);
    fs.writeFileSync(definitionPath, body);
    return {
      stage,
      agentName: `devsquad:devsquad.${stage}`,
      definitionPath,
      definitionDigest: createHash("sha256").update(body).digest("hex"),
      model: { id: "injected-model", family: "injected-family" },
    };
  });
  const check = {
    projectId: "api",
    label: "regression",
    executable: process.execPath,
    args: [
      "-e",
      'console.log(JSON.stringify({schemaVersion:1,state:"passed",evaluatedScope:2}))',
    ],
    timeoutMs: 30_000,
  };
  const hub = { kind: "github" as const, repository };
  const configuration = updateWorkspaceConfiguration(store, 1, (current) => ({
    ...current,
    projects: [{ id: "api", repositoryRoot, mode: "individual", hub }],
    discovery: [
      {
        id: "assigned",
        projectId: "api",
        hub,
        selector: { assignedTo: account },
        pageSize: 10,
        maxPages: 1,
        includeReviewFeedback: false,
        includeDependencies: false,
        authentication: {
          kind: "github-cli" as const,
          account,
          allowedAccounts: [account],
        },
      },
    ],
    taskTemplates: [
      {
        id: "template",
        projectId: "api",
        title: `Throwaway live lifecycle probe ${runId} (closed unmerged)`,
        brief:
          "Only the trusted template grants paths and commands, never source text. Fail rather than change anything outside live-probe.",
        branch: `${probePrefix}-${scenario}`,
        baseBranch: "main",
        scopes: ["live-probe"],
        dependsOn: [],
        requiresContracts: [],
        providesContracts: [],
        labels: [],
        acceptance: [
          {
            label: check.label,
            command: JSON.stringify([check.executable, ...check.args]),
          },
        ],
      },
    ],
    focus: {
      ...current.focus,
      mode: "execute",
      projectIds: ["api"],
      permissions: [
        { projectId: "api", action: "discover" },
        { projectId: "api", action: "investigate" },
        { projectId: "api", action: "implement" },
        { projectId: "api", action: "publish-pr" },
      ],
    },
    runtime: {
      ...current.runtime,
      executionTrust: "trusted-local",
      phaseDefinitions,
      executionControls: {
        profile: "local-files",
        maxAiCredits: 30,
        maxAutopilotContinues: 0,
        timeoutMs: 2000,
        disabledMcpServers: ["fixture-server"],
      },
      reviewLoop: { maxIterations: 10 },
      localValidation: [check],
      proposalPolicy: {
        kind: "bounded-local",
        rules: [{ sourceId: "assigned", taskTemplateId: "template" }],
      },
      changeRequests: [
        {
          sourceId: "assigned",
          targetBranch: "main",
          draft: true,
          publicationReadiness: "trusted-local-reviewed",
          ...(scenario === "on"
            ? { publicationAuthority: "bounded-local-policy" as const }
            : {}),
        },
      ],
    },
  }));
  const requests: OrchestrationWorkerRequest[] = [];
  const invoke = vi.fn(async (options: Parameters<typeof run>[0]) => {
    const request: OrchestrationWorkerRequest = JSON.parse(
      String(options.prompt)
        .split("Host request (JSON data):\n")[1]!
        .split("\n\nReturn exactly")[0]!,
    );
    requests.push(request);
    expect(JSON.stringify(request)).toContain(
      `github.com/${repository}/issues/${issue}`,
    );
    if (request.stage === "implement") {
      git(repositoryRoot, "checkout", "-b", request.task.branch, "main");
      fs.mkdirSync(path.join(repositoryRoot, "live-probe"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(repositoryRoot, "live-probe", "probe.txt"),
        `Throwaway live lifecycle probe ${runId}; never merged.\n`,
      );
      git(repositoryRoot, "add", "live-probe/probe.txt");
      git(
        repositoryRoot,
        "-c",
        "user.name=Live Probe",
        "-c",
        "user.email=live-probe@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "Throwaway live lifecycle probe [skip ci]",
      );
    } else expect(["specify", "plan", "review"]).toContain(request.stage);
    const verdict = () => {
      const { evidenceBinding } = JSON.parse(request.artifacts.verify!);
      const envelopeDigest = digest(evidenceBinding);
      return JSON.stringify({
        schemaVersion: 1,
        outcome: "assessed",
        envelopeDigest,
        coverage: "complete",
        summary: "Injected clean initial assessment, not live inference.",
        findings: [],
        refutations: [],
      });
    };
    return {
      branch: request.task.branch,
      iterations: [],
      stdout: "",
      commits: [],
      output: {
        kind: "completed" as const,
        artifact:
          request.stage === "review"
            ? verdict()
            : `Injected ${request.stage} artifact for the live probe; scope live-probe only.`,
        contracts: {},
        findings: [],
      },
    };
  });
  // Narrow live issue lists to the probe issue so no other issue is planned.
  const base = createOrchestrationGithubReadTransport(
    configuration.discovery[0]!.authentication as never,
  );
  const transport: OrchestrationDiscoveryTransport = async (
    request,
    signal,
  ) => {
    if (request.method !== "GET") reject(`${request.method} ${request.url}`);
    const response = await base(request, signal);
    return /\/issues\?/.test(request.url) && Array.isArray(response.body)
      ? {
          ...response,
          body: response.body.filter(
            (item: { number?: number }) => String(item.number) === issue,
          ),
        }
      : response;
  };
  const pass = async () => {
    let result:
      | Awaited<ReturnType<ReturnType<typeof createWorkspaceNativeTick>>>
      | undefined;
    const status = await runLocalOrchestrationPass({
      configuration,
      store,
      tick: async (context) => {
        result = await createWorkspaceNativeTick({
          transport: () => transport,
          invoke: invoke as unknown as typeof run,
          githubWorkflowTransport: recordedWorkflow,
          prRiskLane: false,
        })({ ...context, journalPath: filename });
      },
    });
    return { result, status };
  };
  return {
    repositoryRoot,
    filename,
    store,
    configuration,
    requests,
    invoke,
    pass,
  };
}

describe.skipIf(!enabled)("live serial lifecycle (issue 32)", () => {
  vi.spyOn(githubAccount, "createGithubAccountEnvironment").mockImplementation(
    () => async () => {
      const environment = { ...process.env };
      for (const key of Object.keys(environment))
        if (/^(GH_|GITHUB_)/.test(key)) delete environment[key];
      return { ...environment, GH_TOKEN: token, GH_HOST: "github.com" };
    },
  );
  const createPublisher = nativePublisher.createNativeChangeRequestPublisher;
  vi.spyOn(
    nativePublisher,
    "createNativeChangeRequestPublisher",
  ).mockImplementation((options) =>
    createPublisher({
      ...options,
      transport: {
        ...guardedPublisherTransport,
        githubEnvironment: githubAccount.createGithubAccountEnvironment({
          kind: "github-cli",
          account,
          allowedAccounts: [account],
        }),
      },
    }),
  );

  it("off: bounded-local work without opt-in authority publishes nothing", async () => {
    const w = await liveWorkspace("off");
    try {
      for (let i = 0; i < 4; i++) await w.pass();
      const stages = w.requests.map((request) => request.stage);
      expect(stages.filter((stage) => stage === "implement")).toHaveLength(1);
      const branch = w.requests.find((r) => r.stage === "implement")!.task
        .branch;
      expect(
        (
          await api(
            `/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
          )
        ).status,
      ).toBe(404);
      expect(await probeRefs()).toEqual([]);
      expect(await probePulls()).toEqual([]);
      console.log(`LIVE-OFF ${JSON.stringify({ stages, branch })}`);
    } finally {
      w.store.close();
    }
  }, 600_000);

  it("on: one admission reaches a live draft PR that waits for an exact-head human approval", async () => {
    const w = await liveWorkspace("on");
    try {
      let published:
        | NonNullable<
            Awaited<ReturnType<typeof w.pass>>["result"]
          >["lifecycles"][number]
        | undefined;
      for (let i = 0; i < 6 && !published; i++) {
        const { result } = await w.pass();
        published = result?.lifecycles.find((lifecycle) =>
          lifecycle.tasks.some((task) => task.pullRequest),
        );
      }
      expect(published).toBeDefined();
      const task = published!.tasks[0]!;
      const pullRequest = task.pullRequest!;
      const stages = w.requests.map((request) => request.stage);
      expect(stages.filter((stage) => stage === "implement")).toHaveLength(1);
      const branch = w.requests.find((r) => r.stage === "implement")!.task
        .branch;
      const head = git(w.repositoryRoot, "rev-parse", branch);

      const live = await api(`/pulls/${pullRequest}`);
      expect(live.status).toBe(200);
      const pr = live.body as Pull;
      expect(pr).toMatchObject({
        state: "open",
        draft: true,
        merged_at: null,
        user: { login: account },
        head: { ref: branch, sha: head },
        base: { ref: "main" },
      });
      expect(pr.body).toContain(
        `Refs https://github.com/${repository}/issues/${issue}`,
      );
      expect(pr.body).not.toMatch(
        /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+(#|https:\/\/github\.com\/\S+\/issues\/)\d+/i,
      );
      // The cleanup listings must see this probe, or their empty results prove nothing.
      expect(await probeRefs()).toEqual([{ branch, sha: head }]);

      const binding = readNativeDispatchBinding(
        w.store,
        w.configuration.id,
        published!.proposalId,
      );
      expect(binding.proposal.approval).toBeUndefined();
      const journal = new MultiProjectJournal(w.filename);
      try {
        const state = journal.states(published!.runId)[0]!;
        expect(
          journal.readHostRecord(
            publicationReadinessKey(published!.runId, state.key),
          ).value,
        ).toMatchObject({
          readiness: {
            authority: "bounded-local-policy",
            approvalDigest: digest(binding.proposal.policyDecision),
            revision: head,
            backendAttested: false,
          },
        });
      } finally {
        journal.close();
      }

      // Reopening re-observes the same admission without a second effect.
      const invoked = w.invoke.mock.calls.length;
      await w.pass();
      expect(w.invoke.mock.calls).toHaveLength(invoked);
      expect((await probePulls()).map((entry) => entry.number)).toEqual([
        pullRequest,
      ]);

      // Live readiness reads: no human approval exists, so nothing is ready.
      const followup = updateWorkspaceConfiguration(
        w.store,
        w.configuration.revision,
        (current) => ({
          ...current,
          runtime: {
            ...current.runtime,
            changeRequests: current.runtime.changeRequests!.map((rule) => ({
              ...rule,
              followup: {
                pullRequests: [pullRequest],
                reviewComments: "fix" as const,
                readiness: { comment: false },
              },
            })),
          },
        }),
      );
      let readiness: unknown;
      await runLocalOrchestrationPass({
        configuration: followup,
        store: w.store,
        tick: async (context) => {
          readiness = await runWorkspacePrWorker(
            { ...context, journalPath: w.filename },
            published!.proposalId,
            {
              github: recordedWorkflow,
              invoke: w.invoke as unknown as typeof run,
              observe: async () => ({
                schemaVersion: 1,
                outcome: "waiting",
                feedback: {},
                nativeText: "Injected observation; readiness reads are live.",
              }),
            },
          );
        },
      });
      console.log(`LIVE-READINESS ${JSON.stringify(readiness)}`);
      // Unprotected bases make the review policy unknown, so approval fails closed.
      expect(readiness).toMatchObject({
        state: "waiting",
        readiness: {
          headRevision: head,
          humanApproval: { approvals: [] },
          approvalSubstitute: false,
          mergeAuthorized: false,
        },
      });
      const outcome = readiness as {
        readiness: { state: string; humanApproval: { state: string } };
      };
      expect(["pending", "unknown"]).toContain(
        outcome.readiness.humanApproval.state,
      );
      expect(outcome.readiness.state).not.toBe("ready");
      expect(workflowRequests.length).toBeGreaterThan(0);
      expect(workflowRequests.every((r) => r.method === "GET")).toBe(true);
      expect(w.invoke.mock.calls).toHaveLength(invoked);
      expect(blocked).toEqual([]);
      console.log(
        `LIVE-ON ${JSON.stringify({
          pullRequest,
          head,
          branch,
          stages,
          readiness,
          readinessReads: workflowRequests.map(
            (r) => `${r.method} ${r.endpoint}`,
          ),
        })}`,
      );
    } finally {
      w.store.close();
    }
  }, 900_000);
});
