import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { claudeCode } from "./AgentProvider.js";
import { createBindMountSandboxProvider } from "./SandboxProvider.js";
import { run } from "./run.js";
import { StructuredOutputError } from "./Output.js";
import * as nativeUsage from "./OrchestrationCopilotUsage.js";
import {
  createSandcastleOrchestrationWorker,
  createDevsquadOrchestrationWorker,
  resolveOrchestrationGitRevision,
  type DevsquadPhaseCapability,
  type OrchestrationLocalExecutionEvidence,
} from "./MultiProjectWorker.js";
import { createMultiProjectSandcastleHost } from "./MultiProjectHostFactory.js";
import { runMultiProjectEntrypoint } from "./MultiProjectEntrypoint.js";
import {
  digest,
  type OrchestrationProject,
  type OrchestrationTask,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";

vi.mock("./run.js", () => ({ run: vi.fn() }));
const folders: string[] = [];
const signal = (): AbortSignal => new AbortController().signal;
const task: OrchestrationTask = {
  id: "one",
  projectId: "api",
  title: "API",
  brief: "brief",
  branch: "work/one",
  baseBranch: "main",
  scopes: ["src"],
  dependsOn: [],
  requiresContracts: [],
  providesContracts: [],
  acceptance: [{ label: "unit", command: "test" }],
  labels: [],
};
const project: OrchestrationProject = {
  id: "api",
  repositoryRoot: process.cwd(),
  mode: "individual",
  hub: { kind: "github", repository: "org/api", pullRequest: 7 },
};
const request = (): OrchestrationWorkerRequest => ({
  stage: "implement",
  task,
  project,
  artifacts: {},
  contracts: {},
  invocation: "test",
  intent: digest("test"),
  revision: "a".repeat(40),
  failures: [],
});
const sandbox = createBindMountSandboxProvider({
  name: "fixture",
  create: async () => {
    throw new Error("fixture must not start a sandbox");
  },
});
const agent = claudeCode("fixture-model");
const receipt = {
  kind: "completed",
  artifact: "artifact",
  contracts: {},
  findings: [],
} as const;
const result = {
  branch: task.branch,
  iterations: [],
  stdout: "",
  commits: [],
  output: { ...receipt, findings: [] },
};
beforeEach(() => vi.mocked(run).mockReset());
afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

describe("explicit installed DevSquad execution", () => {
  it("launches cycle-only accounting without a fabricated credit ceiling and settles uncertain usage", async () => {
    const budget = { reserve: vi.fn(() => undefined), settle: vi.fn() };
    const execute = createDevsquadOrchestrationWorker({
      sandbox: () => sandbox,
      resolveCapability: async () => capability(),
      authorizeCapability: async () => true,
      attestExecution: async () => false,
      executionTrust: "trusted-local",
      recordLocalExecution: async () => {},
      issueBudget: budget,
      executionControls: {
        profile: "local-files",
        maxAutopilotContinues: 0,
        timeoutMs: 2000,
        disabledMcpServers: [],
      },
    });
    vi.mocked(run).mockResolvedValue(result);
    await execute(request(), signal());
    const command = vi.mocked(run).mock.calls[0]![0].agent.buildPrintCommand({
      prompt: "fixture",
      dangerouslySkipPermissions: false,
    });
    expect(command.process!.args).not.toContain("--max-ai-credits");
    expect(budget.reserve).toHaveBeenCalledWith(request(), undefined);
    expect(budget.settle).toHaveBeenCalledWith(
      request(),
      expect.objectContaining({ state: "unknown" }),
    );
  });
  const capability = (
    stage: DevsquadPhaseCapability["stage"] = "implement",
  ): DevsquadPhaseCapability => ({
    framework: "devsquad",
    provider: "copilot",
    stage,
    capabilityId: `devsquad.${stage}`,
    agentName: `devsquad.${stage === "fix" ? "implement" : stage}`,
    definitionDigest: "d".repeat(64),
    model: { id: "fixture-model", family: "fixture-family" },
    available: true,
  });
  const fixture = (selected: DevsquadPhaseCapability | null = capability()) => {
    const authorizeCapability = vi.fn(async () => true);
    const attestExecution = vi.fn(async () => true);
    const resolveCapability = vi.fn(async () => selected);
    const execute = createDevsquadOrchestrationWorker({
      sandbox: () => sandbox,
      resolveCapability,
      authorizeCapability,
      attestExecution,
    });
    vi.mocked(run).mockResolvedValue(result);
    return { execute, resolveCapability, authorizeCapability, attestExecution };
  };
  it("keeps completed mandatory launch evidence when optional model storage fails", async () => {
    const observation = {
      source: "copilot-session-usage",
      sessionId: randomUUID(),
      sessionDigest: "a".repeat(64),
      models: ["gpt-6-luna"],
      family: "gpt",
    } as const;
    vi.spyOn(nativeUsage, "createCopilotUsageCollector").mockImplementation(
      (_request, _model, telemetry) => ({
        capture: () => {},
        finish: async () => {
          telemetry?.observe({
            ...observation,
            models: [...observation.models],
          });
          return {
            state: "unknown",
            diagnostic: "Fixture accounting not available",
          };
        },
      }),
    );
    const recordLocalExecution = vi.fn(
      async (_evidence: OrchestrationLocalExecutionEvidence) => {},
    );
    const input = request();
    const recordModelObservation = vi.fn(() => {
      expect(recordLocalExecution).toHaveBeenLastCalledWith(
        expect.objectContaining({ outcome: "completed" }),
      );
      throw new Error("Fixture optional telemetry storage failure");
    });
    const warning = vi
      .spyOn(process, "emitWarning")
      .mockImplementation(() => {});
    vi.mocked(run).mockResolvedValue(result);
    const execute = createDevsquadOrchestrationWorker({
      sandbox: () => sandbox,
      resolveCapability: async () => capability(),
      authorizeCapability: async () => true,
      attestExecution: async () => false,
      executionTrust: "trusted-local",
      hostPreparedWorktree: true,
      recordLocalExecution,
      recordModelObservation,
    });
    expect(await execute(input, signal())).toMatchObject({ kind: "completed" });
    expect(recordLocalExecution.mock.lastCall?.[0]).not.toHaveProperty(
      "modelObservation",
    );
    expect(recordModelObservation).toHaveBeenCalledWith(input, observation);
    expect(warning).toHaveBeenCalledWith(
      "Optional native launch model evidence could not be recorded",
    );
  });
  it("retains complete credits and the causal stop when receipt extraction masks a real credit exhaustion", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "worker-credits-"));
    folders.push(root);
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", root]);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    const sessionId = randomUUID();
    const cwd = path.join(root, ".sandcastle", "worktrees", "owned");
    const directory = path.join(root, ".copilot", "session-state", sessionId);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, "events.jsonl"),
      [
        {
          type: "session.start",
          data: {
            sessionId,
            selectedModel: "fixture-model",
            context: { cwd, gitRoot: cwd, branch: task.branch },
          },
        },
        { type: "session.warning", data: { warningType: "session_limits" } },
        {
          type: "session.shutdown",
          data: {
            accountingSnapshot: {
              aiCreditsStatus: "complete",
              totalNanoAiu: 30_206_480_000,
            },
          },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n"),
    );
    vi.mocked(run).mockRejectedValue(
      new StructuredOutputError("No structured receipt", {
        tag: "orchestration-receipt",
        rawMatched: undefined,
        commits: [],
        branch: task.branch,
        sessionId,
      }),
    );
    const record = vi.fn(async () => {});
    const budget = { reserve: vi.fn(() => 99_969), settle: vi.fn() };
    const execute = createDevsquadOrchestrationWorker({
      sandbox: () => sandbox,
      resolveCapability: async () => capability(),
      authorizeCapability: async () => true,
      attestExecution: async () => false,
      executionTrust: "trusted-local",
      recordLocalExecution: record,
      issueBudget: budget,
      executionControls: {
        profile: "local-files",
        maxAiCredits: 30,
        maxAutopilotContinues: 0,
        timeoutMs: 2000,
        disabledMcpServers: [],
      },
    });
    const input = {
      ...request(),
      project: { ...project, repositoryRoot: root },
    };
    expect(await execute(input, signal())).toMatchObject({
      kind: "unknown",
      reason:
        "Copilot session credit limit exhausted (30.20648 AI credits used); worker stopped before a completed receipt",
    });
    expect(budget.reserve).toHaveBeenCalledWith(input, 30);
    expect(budget.settle).toHaveBeenCalledWith(
      input,
      expect.objectContaining({
        state: "complete",
        totalNanoAiu: 30_206_480_000,
        sessionId,
      }),
    );
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        outcome: "unknown",
        usage: expect.objectContaining({ totalNanoAiu: 30_206_480_000 }),
      }),
    );
    expect(
      vi.mocked(run).mock.calls[0]![0].agent.buildPrintCommand({
        prompt: "fixture",
        dangerouslySkipPermissions: false,
      }).process!.args,
    ).toContain("30");
    expect(
      vi.mocked(run).mock.calls[0]![0].agent.buildPrintCommand({
        prompt: "fixture",
        dangerouslySkipPermissions: false,
      }).process!.args,
    ).not.toContain("99969");
  });
  it("does not reserve or invoke an unaccounted external backend with native issue limits", async () => {
    const budget = { reserve: vi.fn(() => 100_000), settle: vi.fn() };
    const execute = createDevsquadOrchestrationWorker({
      sandbox: () => sandbox,
      resolveCapability: async () => capability(),
      authorizeCapability: async () => true,
      attestExecution: async () => true,
      issueBudget: budget,
    });
    expect(await execute(request(), signal())).toMatchObject({
      kind: "failed",
      signature: "issue-credit-accounting-unavailable",
    });
    expect(budget.reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
  it.each([
    "specify",
    "plan",
    "decompose",
    "review",
    "implement",
    "fix",
  ] as const)(
    "enforces tool read-only for %s according to phase, without independent-backend claims",
    async (stage) => {
      const records: unknown[] = [];
      const execute = createDevsquadOrchestrationWorker({
        sandbox: () => sandbox,
        resolveCapability: async () => capability(stage),
        authorizeCapability: async () => true,
        attestExecution: async () => {
          throw new Error(
            "Trusted-local is not independent backend attestation",
          );
        },
        executionTrust: "trusted-local",
        recordLocalExecution: async (evidence) => {
          records.push(evidence);
        },
        executionControls: {
          profile: "local-files",
          maxAiCredits: 30,
          maxAutopilotContinues: 0,
          timeoutMs: 2000,
          disabledMcpServers: [],
        },
      });
      vi.mocked(run).mockResolvedValue(result);
      expect(await execute({ ...request(), stage }, signal())).toEqual(receipt);
      const invocation = vi.mocked(run).mock.calls[0]![0];
      const args = invocation.agent.buildPrintCommand({
        prompt: "fixture",
        dangerouslySkipPermissions: true,
      }).process!.args;
      const editing = ["implement", "fix"].includes(stage);
      expect(
        args.slice(
          args.indexOf("--available-tools") + 1,
          args.indexOf("--deny-tool"),
        ),
      ).toEqual(
        editing ? ["view", "read_file", "apply_patch"] : ["view", "read_file"],
      );
      expect(
        args.some(
          (arg, index) =>
            arg === "--deny-tool" && args[index + 1] === "apply_patch",
        ),
      ).toBe(!editing);
      expect(records).toEqual([
        expect.objectContaining({
          stage,
          outcome: "reserved",
          backendAttested: false,
        }),
        expect.objectContaining({
          stage,
          outcome: "admitted",
          backendAttested: false,
        }),
        expect.objectContaining({
          stage,
          outcome: "completed",
          backendAttested: false,
        }),
      ]);
    },
  );
  it("wires the configured framework executor into the runnable host", async () => {
    const framework = fixture();
    const host = createMultiProjectSandcastleHost({
      execute: framework.execute,
      authorize: async () => true,
      validate: async () => {
        throw new Error("this fixture does not run acceptance");
      },
    });
    expect(await host.execute(request(), signal())).toEqual(receipt);
    expect(framework.authorizeCapability).toHaveBeenCalledOnce();
    expect(framework.attestExecution).toHaveBeenCalledOnce();
  });
  it.each([
    "specify",
    "plan",
    "decompose",
    "implement",
    "fix",
    "review",
  ] as const)(
    "invokes the actual named %s capability through run",
    async (stage) => {
      const selected = capability(stage);
      const host = fixture(selected);
      const input = { ...request(), stage };
      const abort = signal();
      expect(await host.execute(input, abort)).toEqual(receipt);
      const invocation = vi.mocked(run).mock.calls[0]![0];
      expect(
        invocation.agent.buildPrintCommand({
          prompt: "fixture",
          dangerouslySkipPermissions: false,
        }).command,
      ).toContain(`--agent '${selected.agentName}'`);
      expect(invocation.maxIterations).toBe(1);
      expect(invocation.signal).toBe(abort);
      expect(host.authorizeCapability).toHaveBeenCalledWith(
        input,
        selected,
        abort,
      );
      expect(host.attestExecution).toHaveBeenCalledWith(
        input,
        selected,
        result,
        abort,
      );
    },
  );
  it.each([
    null,
    { ...capability(), available: false },
    { ...capability(), stage: "plan" as const },
    { ...capability(), definitionDigest: "unverified" },
  ])(
    "has no generic fallback for unavailable or mismatched capabilities",
    async (selected) => {
      const host = fixture(selected);
      expect(await host.execute(request(), signal())).toMatchObject({
        kind: "failed",
        signature: "devsquad-capability-unavailable",
      });
      expect(run).not.toHaveBeenCalled();
      expect(host.authorizeCapability).not.toHaveBeenCalled();
    },
  );
  it("requires authorization and keeps unattested outcomes unknown", async () => {
    const host = fixture();
    host.authorizeCapability.mockResolvedValue(false);
    expect(await host.execute(request(), signal())).toMatchObject({
      kind: "failed",
      signature: "devsquad-route-not-authorized",
    });
    expect(run).not.toHaveBeenCalled();
    host.authorizeCapability.mockResolvedValue(true);
    host.attestExecution.mockResolvedValue(false);
    expect(await host.execute(request(), signal())).toMatchObject({
      kind: "unknown",
    });
  });
  it("binds authorization to immutable model and agent definitions", async () => {
    const selected = { ...capability(), model: { ...capability().model } };
    const host = fixture(selected);
    host.authorizeCapability.mockImplementation(async () => {
      selected.agentName = "generic";
      selected.model.id = "other-model";
      return true;
    });
    expect(await host.execute(request(), signal())).toEqual(receipt);
    const invocation = vi.mocked(run).mock.calls[0]![0];
    const command = invocation.agent.buildPrintCommand({
      prompt: "fixture",
      dangerouslySkipPermissions: false,
    }).command;
    expect(command).toContain("--agent 'devsquad.implement'");
    expect(command).toContain("--model 'fixture-model'");
    expect(command).not.toContain("generic");
  });
  it("forwards the resolved capability's Auto tier to the worker", async () => {
    const host = fixture({
      ...capability(),
      model: { id: "auto", family: "auto", autoTier: "balance" },
    });
    await expect(host.execute(request(), signal())).resolves.toEqual(receipt);
    const command = vi.mocked(run).mock.calls[0]![0].agent.buildPrintCommand({
      prompt: "fixture",
      dangerouslySkipPermissions: false,
    }).command;
    expect(command).toContain("--model 'auto' --auto-tier balance");
  });
  it("does not dispatch after cancellation or use an agent for host verification", async () => {
    const host = fixture();
    const abort = new AbortController();
    host.authorizeCapability.mockImplementation(async () => {
      abort.abort();
      return true;
    });
    expect(await host.execute(request(), abort.signal)).toMatchObject({
      kind: "unknown",
    });
    await expect(
      host.execute({ ...request(), stage: "verify" }, signal()),
    ).rejects.toThrow(/host/);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("real worker and host wiring", () => {
  it("uses the existing bounded run API with isolated branch strategy, receipt schema, and cancellation", async () => {
    vi.mocked(run).mockResolvedValue(result);
    const execute = createSandcastleOrchestrationWorker({
      agent,
      sandbox: () => sandbox,
    });
    const abort = signal();
    await expect(execute(request(), abort)).resolves.toEqual(receipt);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: project.repositoryRoot,
        signal: abort,
        agent,
        sandbox,
        maxIterations: 1,
        branchStrategy: {
          type: "branch",
          branch: task.branch,
          baseBranch: task.baseBranch,
        },
        output: expect.objectContaining({ tag: "orchestration-receipt" }),
      }),
    );
  });
  it.each(["wrong-branch", "dirty-worktree"])(
    "keeps %s outcomes unknown",
    async (failure) => {
      vi.mocked(run).mockResolvedValue({
        ...result,
        ...(failure === "wrong-branch"
          ? { branch: "unexpected" }
          : { preservedWorktreePath: "preserved" }),
      });
      const execute = createSandcastleOrchestrationWorker({
        agent,
        sandbox: () => sandbox,
      });
      await expect(execute(request(), signal())).resolves.toMatchObject({
        kind: "unknown",
      });
    },
  );
  it("rejects host verification as a worker phase and invalid authority receipts", async () => {
    const execute = createSandcastleOrchestrationWorker({
      agent,
      sandbox: () => sandbox,
    });
    await expect(
      execute({ ...request(), stage: "verify" }, signal()),
    ).rejects.toThrow(/host/);
    expect(run).not.toHaveBeenCalled();
    const invalid = { ...result, output: { ...result.output, approved: true } };
    vi.mocked(run).mockResolvedValue(invalid);
    await expect(execute(request(), signal())).rejects.toThrow();
  });
  it("routes task-specific PRs and fails closed for mismatched branch bindings or missing ADO capability", async () => {
    const transport = vi.fn(async (url: string) => {
      if (url.includes("/pulls/"))
        return {
          state: "open",
          head: { sha: "a".repeat(40), ref: "another-branch" },
          base: { ref: "main" },
        };
      throw new Error("unexpected request after failed binding");
    });
    const host = createMultiProjectSandcastleHost({
      agent,
      sandbox: () => sandbox,
      authorize: async () => false,
      validate: async () => {
        throw new Error("validation must be supplied by the host");
      },
      githubTransport: transport,
    });
    const evidence = await host.observe(
      project,
      { ...task, pullRequest: 9 },
      signal(),
    );
    expect(evidence.policiesKnown).toBe(false);
    expect(transport).toHaveBeenCalledWith(
      "/repos/org/api/pulls/9",
      expect.any(AbortSignal),
    );
    const ado = await host.observe(
      {
        ...project,
        hub: {
          kind: "ado",
          organization: "org",
          project: "project",
          repository: "repo",
          pullRequest: 7,
        },
      },
      task,
      signal(),
    );
    expect(ado.diagnostic).toContain("not configured");
  });
  it("rejects ambiguous CLI input and modules without trusted capabilities", async () => {
    await expect(runMultiProjectEntrypoint({})).rejects.toThrow(/exactly one/);
    await expect(
      runMultiProjectEntrypoint({ config: "unused", demoDirectory: "unused" }),
    ).rejects.toThrow(/exactly one/);
    const folder = mkdtempSync(path.join(os.tmpdir(), "sandcastle-config-"));
    folders.push(folder);
    const config = path.join(folder, "invalid.mjs");
    writeFileSync(
      config,
      "export default {catalog: {}, journalPath: 'relative.sqlite', host: {}}",
    );
    await expect(runMultiProjectEntrypoint({ config })).rejects.toThrow(
      /capabilities/,
    );
  });
});

describe("read-only Git revision and file-scope verifier", () => {
  const repository = (): string => {
    const root = mkdtempSync(path.join(os.tmpdir(), "sandcastle-git-"));
    folders.push(root);
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", root]);
    execFileSync("git", ["-C", root, "config", "core.autocrlf", "false"]);
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "api.ts"), "baseline\n");
    commit(root);
    return root;
  };
  const commit = (root: string): void => {
    execFileSync("git", ["-C", root, "add", "--all"]);
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      "Fixture\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>",
    ]);
  };
  it.each([
    "absent",
    "clean",
    "ignored",
    "tracked",
    "untracked",
    "outside",
    "detached",
    "moved",
    "other-branch-at-path",
  ] as const)(
    "validates a retained managed worktree before any worker launch: %s",
    async (mode) => {
      const root = repository();
      writeFileSync(path.join(root, ".gitignore"), "*.log\n");
      commit(root);
      const revision = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const worktree = path.join(root, ".sandcastle", "worktrees", "work-one");
      const inWorktree = (...args: string[]) =>
        execFileSync("git", ["-C", worktree, ...args]);
      if (mode === "other-branch-at-path")
        execFileSync("git", [
          "-C",
          root,
          "worktree",
          "add",
          "--quiet",
          "-b",
          "other",
          worktree,
        ]);
      else if (mode !== "absent")
        execFileSync("git", [
          "-C",
          root,
          "worktree",
          "add",
          "--quiet",
          "-b",
          task.branch,
          worktree,
        ]);
      if (mode === "ignored")
        writeFileSync(path.join(worktree, "agent.log"), "ignored output\n");
      if (mode === "tracked" || mode === "other-branch-at-path")
        writeFileSync(path.join(worktree, "src", "api.ts"), "stranded edit\n");
      if (mode === "untracked")
        writeFileSync(path.join(worktree, "src", "new.ts"), "stranded file\n");
      if (mode === "outside")
        writeFileSync(path.join(worktree, "outside.txt"), "stranded file\n");
      if (mode === "detached") inWorktree("checkout", "--quiet", "--detach");
      if (mode === "moved") {
        writeFileSync(path.join(worktree, "src", "api.ts"), "foreign commit\n");
        commit(worktree);
      }
      vi.mocked(run).mockResolvedValue(result);
      const execute = createSandcastleOrchestrationWorker({
        agent,
        sandbox: () => sandbox,
      });
      const outcome = await execute(
        {
          ...request(),
          revision,
          project: { ...project, repositoryRoot: root },
        },
        signal(),
      );
      if (["absent", "clean", "ignored"].includes(mode)) {
        expect(outcome).toEqual(receipt);
        expect(run).toHaveBeenCalledOnce();
      } else {
        expect(outcome).toMatchObject({
          kind: "unknown",
          reason: expect.stringContaining("worker not launched"),
        });
        expect(run).not.toHaveBeenCalled();
      }
    },
  );
  it.each([false, true])(
    "launches into a host-prepared target merge only when the host flags it (flagged: %s)",
    async (flagged) => {
      const root = repository();
      execFileSync("git", ["-C", root, "branch", task.branch]);
      writeFileSync(path.join(root, "src", "api.ts"), "target\n");
      commit(root);
      const worktree = path.join(root, ".sandcastle", "worktrees", "work-one");
      execFileSync("git", [
        "-C",
        root,
        "worktree",
        "add",
        "--quiet",
        worktree,
        task.branch,
      ]);
      writeFileSync(path.join(worktree, "src", "api.ts"), "branch\n");
      commit(worktree);
      const revision = execFileSync(
        "git",
        ["-C", worktree, "rev-parse", "HEAD"],
        {
          encoding: "utf8",
        },
      ).trim();
      try {
        execFileSync(
          "git",
          [
            "-C",
            worktree,
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "merge",
            "--no-ff",
            "--no-commit",
            "main",
          ],
          { stdio: "ignore" },
        );
      } catch {
        // conflict expected
      }
      vi.mocked(run).mockResolvedValue(result);
      const outcome = await createSandcastleOrchestrationWorker({
        agent,
        sandbox: () => sandbox,
        hostPreparedWorktree: flagged,
        recordLocalChanges: async () => {},
      })(
        {
          ...request(),
          revision,
          project: { ...project, repositoryRoot: root },
        },
        signal(),
      );
      if (flagged) expect(run).toHaveBeenCalledOnce();
      else {
        expect(outcome).toMatchObject({ kind: "unknown" });
        expect(run).not.toHaveBeenCalled();
      }
    },
  );
  it.each([false, true])(
    "host records only scoped local-files edits (outside scope: %s)",
    async (outside) => {
      const root = repository();
      execFileSync("git", [
        "-C",
        root,
        "checkout",
        "--quiet",
        "-b",
        task.branch,
      ]);
      writeFileSync(path.join(root, "src", "api.ts"), "model fixture edit\n");
      if (outside)
        writeFileSync(path.join(root, "outside.txt"), "not approved");
      const input = {
        ...request(),
        project: { ...project, repositoryRoot: root },
      };
      vi.mocked(run).mockResolvedValue({
        ...result,
        preservedWorktreePath: root,
      });
      const execute = createSandcastleOrchestrationWorker({
        agent,
        sandbox: () => sandbox,
        executionControls: {
          profile: "local-files",
          maxAiCredits: 30,
          maxAutopilotContinues: 0,
          timeoutMs: 2000,
          disabledMcpServers: [],
        },
      });
      const before = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      if (outside) {
        await expect(execute(input, signal())).rejects.toThrow(
          /exceeds approved task scope/,
        );
        expect(
          execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
            encoding: "utf8",
          }).trim(),
        ).toBe(before);
      } else {
        const hooks = mkdtempSync(
          path.join(os.tmpdir(), "fixture-disallowed-hooks-"),
        );
        folders.push(hooks);
        writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", {
          mode: 0o755,
        });
        execFileSync("git", ["-C", root, "config", "core.hooksPath", hooks]);
        expect(await execute(input, signal())).toEqual(receipt);
        expect(
          execFileSync("git", ["-C", root, "status", "--porcelain"], {
            encoding: "utf8",
          }),
        ).toBe("");
        expect(
          execFileSync(
            "git",
            ["-C", root, "diff", "--name-only", "main", task.branch],
            { encoding: "utf8" },
          ).trim(),
        ).toBe("src/api.ts");
        expect(
          execFileSync("git", ["-C", root, "config", "core.hooksPath"], {
            encoding: "utf8",
          }).trim(),
        ).toBe(hooks);
        expect(
          execFileSync("git", ["-C", root, "log", "-1", "--format=%B"], {
            encoding: "utf8",
          }),
        ).toContain("Co-authored-by:");
      }
    },
  );
  it("refuses a dirty worktree from a different repository even with the expected branch", async () => {
    const root = repository(),
      foreign = repository();
    execFileSync("git", [
      "-C",
      foreign,
      "checkout",
      "--quiet",
      "-b",
      task.branch,
    ]);
    writeFileSync(
      path.join(foreign, "src", "api.ts"),
      "unrelated repository edit\n",
    );
    const before = execFileSync("git", ["-C", foreign, "rev-parse", "HEAD"], {
      encoding: "utf8",
    });
    vi.mocked(run).mockResolvedValue({
      ...result,
      preservedWorktreePath: foreign,
    });
    const execute = createSandcastleOrchestrationWorker({
      agent,
      sandbox: () => sandbox,
      executionControls: {
        profile: "local-files",
        maxAiCredits: 30,
        maxAutopilotContinues: 0,
        timeoutMs: 2000,
        disabledMcpServers: [],
      },
    });
    await expect(
      execute(
        { ...request(), project: { ...project, repositoryRoot: root } },
        signal(),
      ),
    ).rejects.toThrow("repository mismatch");
    expect(
      execFileSync("git", ["-C", foreign, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }),
    ).toBe(before);
  });
  it.each(["dirty", "committed"])(
    "rejects an out-of-scope rename source hidden by Git rename detection (%s)",
    async (state) => {
      const root = repository();
      writeFileSync(
        path.join(root, "outside.txt"),
        "preserve this original file\n",
      );
      commit(root);
      execFileSync("git", ["-C", root, "config", "diff.renames", "true"]);
      execFileSync("git", [
        "-C",
        root,
        "checkout",
        "--quiet",
        "-b",
        task.branch,
      ]);
      execFileSync("git", ["-C", root, "mv", "outside.txt", "src/moved.txt"]);
      expect(
        execFileSync("git", ["-C", root, "diff", "HEAD", "--name-only"], {
          encoding: "utf8",
        }).trim(),
      ).toBe("src/moved.txt");
      const input = {
        ...request(),
        project: { ...project, repositoryRoot: root },
      };
      if (state === "committed") {
        commit(root);
        await expect(
          resolveOrchestrationGitRevision(input.project, task, signal()),
        ).rejects.toThrow(/outside/);
      } else {
        vi.mocked(run).mockResolvedValue({
          ...result,
          preservedWorktreePath: root,
        });
        const execute = createSandcastleOrchestrationWorker({
          agent,
          sandbox: () => sandbox,
          executionControls: {
            profile: "local-files",
            maxAiCredits: 30,
            maxAutopilotContinues: 0,
            timeoutMs: 2000,
            disabledMcpServers: [],
          },
        });
        await expect(execute(input, signal())).rejects.toThrow(
          /exceeds approved task scope/,
        );
      }
    },
  );
  it("resolves the base before branch creation and the actual scoped task commit afterward", async () => {
    const root = repository();
    const p = { ...project, repositoryRoot: root };
    const base = await resolveOrchestrationGitRevision(p, task, signal());
    execFileSync("git", ["-C", root, "checkout", "--quiet", "-b", task.branch]);
    writeFileSync(path.join(root, "src", "api.ts"), "changed\n");
    commit(root);
    const actual = await resolveOrchestrationGitRevision(p, task, signal());
    expect(actual).not.toBe(base);
    expect(actual).toBe(
      execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    );
  });
  it("rejects committed files outside scope, preserving leading whitespace in filenames", async () => {
    const root = repository();
    execFileSync("git", ["-C", root, "checkout", "--quiet", "-b", task.branch]);
    mkdirSync(path.join(root, " src"));
    writeFileSync(path.join(root, " src", "api.ts"), "outside scope\n");
    commit(root);
    await expect(
      resolveOrchestrationGitRevision(
        { ...project, repositoryRoot: root },
        task,
        signal(),
      ),
    ).rejects.toThrow(/outside/);
  });
  it("rejects existing case aliases instead of silently falling back to the base", async () => {
    const root = repository();
    execFileSync("git", ["-C", root, "branch", task.branch.toUpperCase()]);
    await expect(
      resolveOrchestrationGitRevision(
        { ...project, repositoryRoot: root },
        task,
        signal(),
      ),
    ).rejects.toThrow(/case-aliased/);
  });
  it("retains the original baseline when a moving target branch could otherwise hide out-of-scope edits", async () => {
    const root = repository();
    const p = { ...project, repositoryRoot: root };
    const baseline = await resolveOrchestrationGitRevision(p, task, signal());
    execFileSync("git", ["-C", root, "checkout", "--quiet", "-b", task.branch]);
    writeFileSync(path.join(root, "outside.txt"), "unauthorized\n");
    commit(root);
    execFileSync("git", ["-C", root, "branch", "--force", "main", task.branch]);
    await expect(
      resolveOrchestrationGitRevision(p, task, signal(), baseline),
    ).rejects.toThrow(/outside/);
  });
});
