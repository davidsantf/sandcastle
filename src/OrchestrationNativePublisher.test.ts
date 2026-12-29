import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultWorkspaceConfiguration } from "./OrchestrationWorkspace.js";
import { workspaceDiscoverySourceSchema } from "./OrchestrationWorkspaceContract.js";
import {
  createNativeChangeRequestPublisher,
  type NativePublisherTransport,
} from "./OrchestrationNativePublisher.js";
import type { NativePublicationTarget } from "./OrchestrationNativePublication.js";
import type { OrchestrationWorkerRequest } from "./MultiProjectProtocol.js";

const native = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: native.execFile,
}));
const revision = "a".repeat(40);
const intent = "b".repeat(64);
const signal = () => new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());
function fixture(provider: "github" | "ado" = "github") {
  const configuration = defaultWorkspaceConfiguration();
  const hub =
    provider === "github"
      ? { kind: "github" as const, repository: "fixture/api" }
      : {
          kind: "ado" as const,
          organization: "fixture",
          project: "project",
          repository: "api",
        };
  const account = provider === "github" ? "owner" : "owner@example.test";
  const source = workspaceDiscoverySourceSchema.parse({
    id: "assigned",
    projectId: "api",
    hub,
    selector: { assignedTo: account },
    authentication:
      provider === "github"
        ? { kind: "github-cli", account, allowedAccounts: [account] }
        : { kind: "azure-cli", expectedIdentity: account },
  });
  const project = {
    id: "api",
    mode: "individual" as const,
    repositoryRoot: path.resolve("fixture-repository"),
    hub,
  };
  configuration.projects = [project];
  configuration.discovery = [source];
  configuration.focus.mode = "execute";
  configuration.focus.projectIds = ["api"];
  configuration.focus.permissions = [
    { projectId: "api", action: "publish-pr" },
  ];
  configuration.runtime.changeRequests = [
    { sourceId: source.id, targetBranch: "main", draft: true },
  ];
  const target: NativePublicationTarget = {
    source,
    headBranch: "work/issue-1",
    targetBranch: "main",
    draft: true,
  };
  const sourceUrl =
    provider === "github"
      ? "https://github.com/fixture/api/issues/1"
      : "https://dev.azure.com/fixture/project/_workitems/edit/1";
  const request: OrchestrationWorkerRequest = {
    invocation: "fixture",
    intent,
    stage: "verify",
    project: { id: project.id, repositoryRoot: project.repositoryRoot },
    task: {
      id: "task",
      projectId: project.id,
      title: "Scoped change",
      brief: "Fixture",
      branch: target.headBranch,
      baseBranch: "main",
      scopes: ["src"],
      dependsOn: [],
      requiresContracts: [],
      providesContracts: [],
      acceptance: [{ label: "check", command: "fixture-test" }],
      labels: [],
      sourceItem: {
        provider: provider === "github" ? "github" : "azure-devops",
        id: "1",
        url: sourceUrl,
        cause: {
          recordKey: "fixture",
          recordVersion: 1,
          recordDigest: "c".repeat(64),
        },
      },
    },
    revision,
    baseRevision: "c".repeat(40),
    artifacts: {},
    contracts: {},
    failures: [],
  };
  const calls: string[] = [];
  let head: string | undefined;
  const remote =
    provider === "github"
      ? "https://github.com/fixture/api.git"
      : "https://dev.azure.com/fixture/project/_git/api";
  const git = vi.fn<NativePublisherTransport["git"]>(async (command) => {
    const args = command.args;
    if (args.includes("--get-url")) return remote;
    if (args.includes("rev-parse")) return revision;
    if (args.includes("push")) {
      calls.push("push");
      head = revision;
    }
    return "";
  });
  const body = `<!-- sandcastle-change-request:${intent} -->\n\nRefs ${sourceUrl}`;
  const url =
    provider === "github"
      ? "https://github.com/fixture/api/pull/42"
      : "https://dev.azure.com/fixture/project/_git/api/pullrequest/42";
  const pr =
    provider === "github"
      ? {
          number: 42,
          html_url: url,
          state: "open",
          merged: false,
          draft: true,
          title: request.task.title,
          body,
          user: { login: account },
          head: {
            ref: target.headBranch,
            sha: revision,
            repo: { full_name: "fixture/api" },
          },
          base: { ref: "main", repo: { full_name: "fixture/api" } },
        }
      : {
          pullRequestId: 42,
          status: "active",
          isDraft: true,
          description: body,
          sourceRefName: `refs/heads/${target.headBranch}`,
          targetRefName: "refs/heads/main",
          createdBy: { uniqueName: account },
          repository: { id: "repository-id" },
          lastMergeSourceCommit: { commitId: revision },
        };
  const http = vi.fn<NativePublisherTransport["http"]>(async (r) => {
    if (r.method === "POST") {
      calls.push("pr");
      return { status: 201, body: pr };
    }
    if (r.url.includes("/git/ref/"))
      return head
        ? {
            status: 200,
            body: {
              ref: `refs/heads/${target.headBranch}`,
              object: { sha: head },
            },
          }
        : { status: 404, body: {} };
    if (r.url.includes("/refs?"))
      return {
        status: 200,
        body: {
          value: head
            ? [{ name: `refs/heads/${target.headBranch}`, objectId: head }]
            : [],
        },
      };
    if (r.url.includes("/timeline?"))
      return {
        status: 200,
        body: [
          {
            event: "cross-referenced",
            source: {
              issue: { html_url: url, pull_request: { html_url: url } },
            },
          },
        ],
      };
    if (r.url.includes("/workitems?"))
      return { status: 200, body: { value: [{ id: "1" }] } };
    if (r.url.includes("pulls/42") || r.url.includes("pullrequests/42?"))
      return { status: 200, body: pr };
    if (r.url.includes("pulls?") || r.url.includes("pullrequests?"))
      return { status: 200, body: provider === "github" ? [] : { value: [] } };
    return {
      status: 200,
      body: {
        id: "repository-id",
        name: "api",
        project: { id: "project-id", name: "project" },
      },
    };
  });
  const githubEnvironment = vi.fn(async () => ({
    ...process.env,
    GH_TOKEN: "fixture-token",
    GH_HOST: "github.com",
    GIT_SSH_COMMAND: "do-not-inherit",
    GIT_CONFIG_COUNT: "9",
    GIT_DIR: "wrong-repository",
    GITHUB_TOKEN: "unrelated-token",
    AZURE_DEVOPS_EXT_PAT: "unrelated-token",
  }));
  const azureCredential = vi.fn(async () => ({
    kind: "bearer" as const,
    token: "fixture-token",
  }));
  const transport = { git, http, githubEnvironment, azureCredential };
  const make = (overrides: Partial<NativePublisherTransport> = {}) =>
    createNativeChangeRequestPublisher({
      configuration,
      target,
      transport: { ...transport, ...overrides },
    });
  const fence = vi.fn(async () => {
    calls.push("fence");
  });
  return {
    configuration,
    request,
    target,
    transport,
    calls,
    make,
    fence,
    pr,
    remote,
    setHead: (value: string | undefined) => {
      head = value;
    },
  };
}
describe("real host-owned native publication transports (no network writes)", () => {
  it.each([
    ["absent-pr-exact-head", true],
    ["absent-pr-moved-head", false],
    ["absent-pr-no-branch", false],
    ["attested-pr-exact-head", false],
  ] as const)(
    "answers resumable read-only for a branch-push fence only when create could finish: %s",
    async (mode, expected) => {
      const f = fixture();
      f.setHead(
        mode === "absent-pr-moved-head"
          ? "f".repeat(40)
          : mode === "absent-pr-no-branch"
            ? undefined
            : revision,
      );
      const http = vi.fn<NativePublisherTransport["http"]>(async (request) =>
        request.url.includes("/pulls?")
          ? {
              status: 200,
              body: mode === "attested-pr-exact-head" ? [{ number: 42 }] : [],
            }
          : f.transport.http(request),
      );
      const publisher = f.make({ http });
      await expect(
        publisher.resumable!(f.request, intent, signal()),
      ).resolves.toBe(expected);
      expect(http.mock.calls.every(([r]) => r.method === "GET")).toBe(true);
      expect(f.transport.git).not.toHaveBeenCalled();
      expect(fixture("ado").make().resumable).toBeUndefined();
    },
  );
  it.each([
    "exact",
    "absent",
    "ambiguous",
    "changed-title",
    "changed-body",
    "changed-actor",
    "missing-link",
    "moved-ref",
    "unavailable",
  ] as const)(
    "reconciles an admitted GitHub PR read-only only on exact evidence: %s",
    async (mode) => {
      const f = fixture();
      f.setHead(mode === "moved-ref" ? "f".repeat(40) : revision);
      const observed = vi.fn<NativePublisherTransport["http"]>(
        async (request) => {
          if (request.url.includes("/pulls?")) {
            expect(request.url).toContain(
              "state=all&head=fixture%3Awork%2Fissue-1&base=main",
            );
            if (mode === "unavailable") return { status: 503, body: {} };
            return {
              status: 200,
              body:
                mode === "absent"
                  ? []
                  : mode === "ambiguous"
                    ? [{ number: 42 }, { number: 43 }]
                    : [{ number: 42 }],
            };
          }
          if (request.url.includes("/pulls/42")) {
            const pr = structuredClone(f.pr);
            if (!pr.user) throw new Error("Expected GitHub PR");
            if (mode === "changed-title") pr.title += " changed";
            if (mode === "changed-body") pr.body += "\nchanged";
            if (mode === "changed-actor") pr.user.login = "wrong-account";
            return { status: 200, body: pr };
          }
          if (mode === "missing-link" && request.url.includes("/timeline?"))
            return { status: 200, body: [] };
          return f.transport.http(request);
        },
      );
      const reconcile = f.make({ http: observed }).reconcile!;
      const result = reconcile(f.request, intent, signal());
      if (mode === "unavailable") {
        await expect(result).rejects.toThrow(
          "preserve the reservation, do not replay",
        );
      } else {
        await expect(result).resolves.toEqual(
          mode === "exact"
            ? {
                pullRequest: 42,
                revision,
                intent,
                url: "https://github.com/fixture/api/pull/42",
              }
            : undefined,
        );
      }
      expect(
        observed.mock.calls.every(([request]) => request.method === "GET"),
      ).toBe(true);
      expect(f.transport.git).not.toHaveBeenCalled();
    },
  );

  it.each(["github", "ado"] as const)(
    "publishes %s through Git and provider POST, then independently reads branch/PR/link",
    async (provider) => {
      const f = fixture(provider);
      const publisher = f.make();
      expect(await publisher.authorize(f.request, intent, signal())).toBe(true);
      const result = await publisher.create(
        f.request,
        intent,
        signal(),
        f.fence,
      );
      expect(result.state).toBe("completed");
      expect(f.calls).toEqual(["fence", "push", "fence", "pr"]);
      if (provider === "ado") expect(publisher.reconcile).toBeUndefined();
      const push = f.transport.git.mock.calls.find(([c]) =>
        c.args.includes("push"),
      )![0];
      expect(push.args).toContain(
        "--force-with-lease=refs/heads/work/issue-1:",
      );
      expect(push.args).toContain("--no-verify");
      expect(push.args).toContain(`${revision}:refs/heads/work/issue-1`);
      expect(push.args.at(-2)).toBe(f.remote);
      expect(push.args.join(" ")).not.toContain("fixture-token");
      expect(push.env).toMatchObject({
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      });
      expect(push.env.GIT_DIR).toBeUndefined();
      expect(push.env.GIT_SSH_COMMAND).toBeUndefined();
      expect(push.env.GITHUB_TOKEN).toBeUndefined();
      expect(push.env.AZURE_DEVOPS_EXT_PAT).toBeUndefined();
      expect(push.env.GIT_CONFIG_COUNT).toBe(provider === "ado" ? "2" : "1");
      if (result.state !== "completed") throw new Error("Missing receipt");
      expect(await publisher.attest(f.request, result.receipt, signal())).toBe(
        true,
      );
      expect(
        f.transport.http.mock.calls.filter(([r]) => r.method === "POST"),
      ).toHaveLength(1);
      if (provider === "ado") {
        expect(
          f.transport.http.mock.calls.find(([r]) => r.method === "POST")![0]
            .body,
        ).toMatchObject({ workItemRefs: [{ id: "1" }], isDraft: true });
        expect(f.transport.azureCredential).toHaveBeenCalledTimes(2);
        expect(f.transport.githubEnvironment).not.toHaveBeenCalled();
        // Exercise installed Git's URL-matched credential configuration without contacting a server.
        expect(
          execFileSync(
            "git",
            [
              ...push.args.slice(0, push.args.indexOf("push")),
              "config",
              "--get-urlmatch",
              "http.extraHeader",
              f.remote,
            ],
            {
              env: push.env,
              cwd: os.tmpdir(),
              encoding: "utf8",
            },
          ).trim(),
        ).toBe("AUTHORIZATION: bearer fixture-token");
      } else {
        expect(push.env.GH_TOKEN).toBe("fixture-token");
        expect(f.transport.githubEnvironment).toHaveBeenCalledTimes(2);
        expect(f.transport.azureCredential).not.toHaveBeenCalled();
      }
      const prefix = push.args.slice(0, push.args.indexOf("push"));
      // Fetch URL expansion alone does not detect pushInsteadOf; read both surfaces.
      const rewrite = [
        "-c",
        `url.https://unrelated.invalid/.pushInsteadOf=${provider === "github" ? "https://github.com/" : "https://dev.azure.com/"}`,
        ...prefix,
      ];
      expect(
        execFileSync("git", [...rewrite, "ls-remote", "--get-url", f.remote], {
          env: push.env,
          cwd: process.cwd(),
          encoding: "utf8",
        }).trim(),
      ).toBe(f.remote);
      expect(
        execFileSync(
          "git",
          [
            ...rewrite,
            "config",
            "--null",
            "--get-regexp",
            "^url\\..*\\.pushinsteadof$",
          ],
          {
            env: push.env,
            cwd: process.cwd(),
            encoding: "utf8",
          },
        ),
      ).toContain(
        `url.https://unrelated.invalid/.pushinsteadof\n${provider === "github" ? "https://github.com/" : "https://dev.azure.com/"}\0`,
      );
    },
  );
  it.each(["github", "ado"] as const)(
    "does not overwrite a different %s branch",
    async (provider) => {
      const f = fixture(provider);
      f.setHead("d".repeat(40));
      expect(
        (await f.make().create(f.request, intent, signal(), f.fence)).state,
      ).toBe("unknown");
      expect(f.calls).toEqual([]);
    },
  );
  it("reuses an exact already-published head without pushing it again", async () => {
    const f = fixture();
    f.setHead(revision);
    expect(
      (await f.make().create(f.request, intent, signal(), f.fence)).state,
    ).toBe("completed");
    expect(f.calls).toEqual(["fence", "pr"]);
  });
  it.each(["grant", "target", "account", "source", "root", "scope"] as const)(
    "fails closed before transport on missing/mismatched %s",
    async (kind) => {
      const f = fixture();
      if (kind === "grant") f.configuration.focus.permissions = [];
      if (kind === "target") f.configuration.runtime.changeRequests = [];
      if (kind === "account") delete f.target.source.authentication;
      if (kind === "source")
        f.request.task.sourceItem!.url =
          "https://github.com/other/api/issues/1";
      if (kind === "root")
        f.request.project.repositoryRoot = path.resolve("other-repository");
      if (kind === "scope") f.configuration.focus.team = "exact-team";
      const publisher = f.make();
      expect(await publisher.authorize(f.request, intent, signal())).toBe(
        false,
      );
      expect(
        (await publisher.create(f.request, intent, signal(), f.fence)).state,
      ).toBe("failed");
      expect(f.transport.git).not.toHaveBeenCalled();
      expect(f.transport.http).not.toHaveBeenCalled();
    },
  );
  it("requires a durable per-effect fence even when a caller skips authorize", async () => {
    const f = fixture();
    expect((await f.make().create(f.request, intent, signal())).state).toBe(
      "failed",
    );
    expect(f.transport.githubEnvironment).not.toHaveBeenCalled();
  });
  it("rejects a rewritten destination before any remote mutation", async () => {
    const f = fixture();
    f.transport.git.mockImplementation(async ({ args }) =>
      args.includes("--get-url") ? "https://other.invalid/repository" : "",
    );
    expect(
      (await f.make().create(f.request, intent, signal(), f.fence)).state,
    ).toBe("unknown");
    expect(f.calls).toEqual([]);
  });
  it.each(["github", "ado"] as const)(
    "rejects an active %s pushInsteadOf using installed Git without contacting the destination",
    async (provider) => {
      const f = fixture(provider);
      const execute = f.transport.git.getMockImplementation()!;
      f.transport.git.mockImplementation(async (command) =>
        command.args.includes("--get-regexp")
          ? execFileSync(
              "git",
              [
                "-c",
                `url.https://unrelated.invalid/.pushInsteadOf=${f.remote}`,
                ...command.args,
              ],
              {
                env: command.env,
                cwd: process.cwd(),
                encoding: "utf8",
              },
            )
          : execute(command),
      );
      expect(
        await f.make().create(f.request, intent, signal(), f.fence),
      ).toMatchObject({
        state: "unknown",
        evidence: expect.stringContaining("git-preflight"),
      });
      expect(f.calls).toEqual([]);
      expect(f.transport.http).not.toHaveBeenCalled();
    },
  );
  it("allows unrelated push rewrites without weakening exact destination checks", async () => {
    const f = fixture();
    const execute = f.transport.git.getMockImplementation()!;
    f.transport.git.mockImplementation(async (command) =>
      command.args.includes("--get-regexp")
        ? "url.https://other.invalid/.pushinsteadof\nhttps://unrelated.invalid/\0"
        : execute(command),
    );
    expect(
      (await f.make().create(f.request, intent, signal(), f.fence)).state,
    ).toBe("completed");
  });
  it("refuses a stale local head", async () => {
    const f = fixture();
    f.transport.git.mockImplementation(async ({ args }) =>
      args.includes("--get-url")
        ? f.remote
        : args.includes("rev-parse")
          ? "d".repeat(40)
          : "",
    );
    expect(
      (await f.make().create(f.request, intent, signal(), f.fence)).state,
    ).toBe("unknown");
    expect(f.calls).toEqual([]);
  });
  it("does not create another PR when the provider already has one", async () => {
    const f = fixture();
    const read = f.transport.http.getMockImplementation()!;
    f.transport.http.mockImplementation(async (r) =>
      r.url.includes("/pulls?")
        ? { status: 200, body: [{ number: 99 }] }
        : read(r),
    );
    expect(
      (await f.make().create(f.request, intent, signal(), f.fence)).state,
    ).toBe("unknown");
    expect(f.calls).toEqual([]);
  });
  it("does not create a PR after an ambiguous push or failed branch readback", async () => {
    const f = fixture();
    f.transport.git.mockImplementation(async ({ args }) => {
      if (args.includes("push"))
        throw new Error("secret transport detail fixture-token");
      return args.includes("--get-url")
        ? f.remote
        : args.includes("rev-parse")
          ? revision
          : "";
    });
    expect(await f.make().create(f.request, intent, signal(), f.fence)).toEqual(
      {
        state: "unknown",
        evidence:
          "Native publication branch-push failed or is unresolved; inspect retained intent, do not replay",
      },
    );
    expect(f.transport.http.mock.calls.some(([r]) => r.method === "POST")).toBe(
      false,
    );
  });
  it("checks ownership again between a successful push and PR creation", async () => {
    const f = fixture();
    f.fence.mockImplementation(async () => {
      f.calls.push("fence");
      if (f.calls.includes("push")) throw new Error("ownership lost");
    });
    expect(
      (await f.make().create(f.request, intent, signal(), f.fence)).state,
    ).toBe("unknown");
    expect(f.calls).toEqual(["fence", "push", "fence"]);
    expect(f.transport.http.mock.calls.some(([r]) => r.method === "POST")).toBe(
      false,
    );
  });
  it.each([false, true])(
    "names the GitHub push fence and resumes with only a create-only exact push (provider stored=%s)",
    async (stored) => {
      const f = fixture();
      const git = f.transport.git.getMockImplementation()!;
      let lost = true;
      f.transport.git.mockImplementation(async (command) => {
        if (!command.args.includes("push") || !lost) return git(command);
        lost = false;
        await git(command);
        if (!stored) f.setHead(undefined);
        throw new Error("fixture-token lost push response");
      });
      expect(
        await f.make().create(f.request, intent, signal(), f.fence),
      ).toMatchObject({
        state: "unknown",
        evidence: expect.stringContaining("branch-push"),
      });
      expect(f.fence.mock.calls).toEqual([["branch-push"]]);
      const resume = vi.fn(async (_effect?: string) => {});
      expect(
        (await f.make().create(f.request, intent, signal(), resume)).state,
      ).toBe("completed");
      expect(resume.mock.calls).toEqual(
        stored ? [["pr-create"]] : [["branch-push"], ["pr-create"]],
      );
      const pushes = f.transport.git.mock.calls
        .map(([command]) => command.args)
        .filter((args) => args.includes("push"));
      expect(pushes).toHaveLength(stored ? 1 : 2);
      for (const args of pushes) {
        expect(args).toContain(
          `--force-with-lease=refs/heads/${f.target.headBranch}:`,
        );
        expect(args).toContain(`${revision}:refs/heads/${f.target.headBranch}`);
      }
      expect(
        f.transport.http.mock.calls.filter(([r]) => r.method === "POST"),
      ).toHaveLength(1);
    },
  );
  it("keeps ADO effect fences unnamed", async () => {
    const f = fixture("ado");
    await f.make().create(f.request, intent, signal(), f.fence);
    expect(f.fence.mock.calls).toEqual([[], []]);
  });
  it.each([false, true])(
    "never retries a lost PR POST response (provider committed=%s)",
    async (committed) => {
      const f = fixture();
      const read = f.transport.http.getMockImplementation()!;
      let stored = false;
      f.transport.http.mockImplementation(async (r) => {
        if (r.method === "POST") {
          expect(f.fence).toHaveBeenLastCalledWith("pr-create");
          stored = committed;
          throw new Error("fixture-token lost response");
        }
        if (stored && r.url.includes("/pulls?"))
          return { status: 200, body: [{ number: 42 }] };
        return read(r);
      });
      const result = await f
        .make()
        .create(f.request, intent, signal(), f.fence);
      expect(result).toMatchObject({
        state: "unknown",
        evidence: expect.stringContaining("pr-create"),
      });
      expect(JSON.stringify(result)).not.toContain("fixture-token");
      const recovered = await f.make().reconcile!(f.request, intent, signal());
      expect(recovered?.pullRequest).toBe(committed ? 42 : undefined);
      expect(f.calls.filter((effect) => effect === "push")).toHaveLength(1);
      expect(
        f.transport.http.mock.calls.filter(([r]) => r.method === "POST"),
      ).toHaveLength(1);
    },
  );
  it.each(["head", "account", "target", "draft", "link"] as const)(
    "does not attest mismatched %s",
    async (kind) => {
      const f = fixture();
      const publisher = f.make();
      const result = await publisher.create(
        f.request,
        intent,
        signal(),
        f.fence,
      );
      if (result.state !== "completed") throw new Error("Missing receipt");
      const pr = f.pr;
      if (!pr.head || !pr.user || !pr.base)
        throw new Error("Expected GitHub fixture");
      if (kind === "head") pr.head.sha = "d".repeat(40);
      if (kind === "account") pr.user.login = "another-user";
      if (kind === "target") pr.base.ref = "other-branch";
      if (kind === "draft") pr.draft = false;
      if (kind === "link") pr.body = "Unrelated body";
      expect(await publisher.attest(f.request, result.receipt, signal())).toBe(
        false,
      );
    },
  );
  it("requires provider-observed issue linkage, not just its own submitted body", async () => {
    const f = fixture();
    const publisher = f.make();
    const result = await publisher.create(f.request, intent, signal(), f.fence);
    if (result.state !== "completed") throw new Error("Missing receipt");
    const read = f.transport.http.getMockImplementation()!;
    f.transport.http.mockImplementation(async (r) =>
      r.url.includes("/timeline?") ? { status: 200, body: [] } : read(r),
    );
    expect(await publisher.attest(f.request, result.receipt, signal())).toBe(
      false,
    );
  });
  it.each([true, false])(
    "bounds timeline pagination while handling late links: linked=%s",
    async (linked) => {
      const f = fixture();
      const publisher = f.make();
      const result = await publisher.create(
        f.request,
        intent,
        signal(),
        f.fence,
      );
      if (result.state !== "completed") throw new Error("Missing receipt");
      const read = f.transport.http.getMockImplementation()!;
      f.transport.http.mockImplementation(async (r) =>
        r.url.includes("/timeline?") && !(linked && r.url.endsWith("&page=2"))
          ? {
              status: 200,
              body: Array.from({ length: 100 }, () => ({ event: "commented" })),
            }
          : read(r),
      );
      expect(await publisher.attest(f.request, result.receipt, signal())).toBe(
        linked,
      );
      expect(
        f.transport.http.mock.calls.filter(([r]) =>
          r.url.includes("/timeline?"),
        ),
      ).toHaveLength(linked ? 2 : 8);
    },
  );
  it("requires a real ADO work-item association and matching authenticated author", async () => {
    const f = fixture("ado");
    const publisher = f.make();
    const result = await publisher.create(f.request, intent, signal(), f.fence);
    if (result.state !== "completed") throw new Error("Missing receipt");
    const read = f.transport.http.getMockImplementation()!;
    f.transport.http.mockImplementation(async (r) =>
      r.url.includes("/workitems?")
        ? { status: 200, body: { value: [] } }
        : read(r),
    );
    expect(await publisher.attest(f.request, result.receipt, signal())).toBe(
      false,
    );
    f.transport.http.mockImplementation(read);
    if (!f.pr.createdBy) throw new Error("Expected ADO fixture");
    f.pr.createdBy.uniqueName = "another@example.test";
    expect(await publisher.attest(f.request, result.receipt, signal())).toBe(
      false,
    );
  });
  it.each(["github", "ado"] as const)(
    "holds %s authentication failure without leaking errors or using an ambient identity",
    async (provider) => {
      const f = fixture(provider);
      const failure = async () => {
        throw new Error("fixture-token private credential details");
      };
      const result = await f
        .make({ githubEnvironment: failure, azureCredential: failure })
        .create(f.request, intent, signal(), f.fence);
      expect(result).toMatchObject({
        state: "unknown",
        evidence: expect.stringContaining("authentication"),
      });
      expect(JSON.stringify(result)).not.toContain("fixture-token");
      expect(f.transport.git).not.toHaveBeenCalled();
      expect(f.transport.http).not.toHaveBeenCalled();
    },
  );
  it("honors cancellation before credentials or any process/HTTP work", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    expect(
      (await f.make().create(f.request, intent, controller.signal, f.fence))
        .state,
    ).toBe("unknown");
    expect(f.transport.githubEnvironment).not.toHaveBeenCalled();
    expect(f.transport.git).not.toHaveBeenCalled();
    expect(f.transport.http).not.toHaveBeenCalled();
  });
  it("uses the actual execFile Git boundary with bounded, shell-free Windows-safe options", async () => {
    const f = fixture();
    native.execFile.mockImplementation(
      (
        file: string,
        args: string[],
        options: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
        callback: (error: Error | null, stdout: string) => void,
      ) => {
        expect(file).toBe("git");
        if (args.includes("--get-regexp")) {
          callback(
            Object.assign(new Error("No matching config"), { code: 1 }),
            "",
          );
          return;
        }
        void f.transport.git({ args, ...options }).then(
          (stdout) => callback(null, stdout),
          (error) => callback(error, ""),
        );
      },
    );
    const publisher = createNativeChangeRequestPublisher({
      configuration: f.configuration,
      target: f.target,
      transport: {
        http: f.transport.http,
        githubEnvironment: f.transport.githubEnvironment,
      },
    });
    expect(
      (await publisher.create(f.request, intent, signal(), f.fence)).state,
    ).toBe("completed");
    expect(native.execFile).toHaveBeenCalled();
    for (const [, args, options] of native.execFile.mock.calls) {
      expect(options).toMatchObject({
        timeout: 60000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      expect(options.shell).toBeUndefined();
      expect(args.join(" ")).not.toContain("fixture-token");
    }
  });
  it("uses the actual default HTTP implementation with bearer headers, no redirects and bounded cancellation", async () => {
    const f = fixture();
    const mockedFetch = vi.fn(async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer fixture-token");
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const result = await f.transport.http({
        url,
        method: init.method as "GET" | "POST",
        token: "fixture-token",
        signal: signal(),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return { status: result.status, json: async () => result.body };
    });
    vi.stubGlobal("fetch", mockedFetch);
    const publisher = createNativeChangeRequestPublisher({
      configuration: f.configuration,
      target: f.target,
      transport: {
        git: f.transport.git,
        githubEnvironment: f.transport.githubEnvironment,
      },
    });
    expect(
      (await publisher.create(f.request, intent, signal(), f.fence)).state,
    ).toBe("completed");
    expect(mockedFetch).toHaveBeenCalled();
  });
});
