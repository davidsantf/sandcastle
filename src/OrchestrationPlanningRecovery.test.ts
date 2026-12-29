import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import {
  OrchestrationWorkspaceStore,
  initializeWorkspace,
  updateWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import { reconcileUnstartedWorkspacePlanning } from "./OrchestrationPlanningRecovery.js";
import { orchestrationServiceDigest } from "./OrchestrationOperations.js";
import { createOrchestrationProposalQueue } from "./OrchestrationProposal.js";
import { intakeTestItem } from "./OrchestrationProposal.test.js";
import {
  createOrchestrationProposalTask,
  createDevsquadProposalPlanner,
} from "./OrchestrationNativeHost.js";
import { buildLogFilename } from "./run.js";
import {
  digest,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import { copilot } from "./AgentProvider.js";
import { buildMultiProjectWorkerPrompt } from "./MultiProjectWorker.js";
const roots: string[] = [];
const event = () => ({
  kind: "fixture-evidence",
  at: new Date().toISOString(),
});
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => fs.rmSync(root, { force: true, recursive: true })),
);
const controls = {
  profile: "local-files" as const,
  maxAiCredits: 30,
  maxAutopilotContinues: 0,
  timeoutMs: 2000,
  disabledMcpServers: ["fixture"],
};
async function fixture(plan = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-recovery-"));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "fixture@example.test");
  git("config", "user.name", "Fixture");
  git("commit", "--allow-empty", "-m", "base");
  const store = new OrchestrationWorkspaceStore(
    path.join(root, "fixture.sqlite"),
  );
  initializeWorkspace(store, "fixture");
  const config = updateWorkspaceConfiguration(store, 1, (c) => ({
    ...c,
    ...(plan
      ? {
          runtime: {
            ...c.runtime,
            executionControls: controls,
            phaseDefinitions: [
              {
                stage: "plan" as const,
                agentName: "devsquad.plan",
                definitionPath: path.join(root, "plan.agent.md"),
                definitionDigest: digest("plan definition"),
                model: { id: "fixture-model", family: "fixture" },
              },
            ],
          },
        }
      : {}),
    projects: [
      {
        id: "api",
        repositoryRoot: root,
        mode: "individual",
        hub: { kind: "github", repository: "org/api" },
      },
    ],
    taskTemplates: [
      {
        id: "code",
        projectId: "api",
        title: "Scoped correction",
        branch: "orchestration/code",
        baseBranch: "main",
        brief: "Fix scoped code",
        scopes: ["code.ts"],
        dependsOn: [],
        requiresContracts: [],
        providesContracts: [],
        acceptance: [{ label: "regression", command: "trusted" }],
        labels: [],
      },
    ],
  }));
  const queue = createOrchestrationProposalQueue({
    store,
    namespace: config.id,
  });
  const proposal = queue.ingest(intakeTestItem(), config.revision);
  await queue
    .plan(
      proposal.id,
      async () => {
        throw new Error("prelaunch");
      },
      new AbortController().signal,
    )
    .catch(() => undefined);
  const task = createOrchestrationProposalTask(
    config.taskTemplates[0]!,
    proposal.source,
    config.revision,
  );
  git("branch", task.branch, "main");
  const baseRevision = git("rev-parse", task.branch);
  const launchKey = `local-execution/${digest("launch")}`;
  store.compareAndSwap(
    launchKey,
    0,
    {
      outcome: plan ? "completed" : "unknown",
      stage: "specify",
      projectId: "api",
      taskId: task.id,
      branch: task.branch,
      baseBranch: "main",
      configurationRevision: config.revision,
    },
    event(),
  );
  const ownerKey = `service-owner/${orchestrationServiceDigest(config.id)}`;
  store.compareAndSwap(ownerKey, 0, { state: "released" }, event());
  const log = path.join(
    root,
    ".sandcastle",
    "logs",
    buildLogFilename(
      task.branch,
      undefined,
      `orchestration-api-${task.id}-specify`,
    ),
  );
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const text = `\n--- Run started: 2026-11-11T20:20:13.062Z ---\nSandcastle Run\n  Agent: orchestration-api-${task.id}-specify\n  Sandbox: no-sandbox\n  Max iterations: 1\n  Branch: ${task.branch}\nIteration 1/1\nGit worktree operation failed: Preparing worktree (new branch '${task.branch}')\nerror: unable to create file long/path: Filename too long\nfatal: cannot create directory at 'long/path': Filename too long\n`;
  fs.writeFileSync(log, text);
  return {
    root,
    store,
    queue,
    git,
    task,
    ownerKey,
    log,
    config,
    evidence: {
      proposalId: proposal.id,
      launchKey,
      logDigest: digest(text),
      baseRevision,
    },
  };
}
async function planFixture() {
  const f = await fixture(true);
  let captured: OrchestrationWorkerRequest | undefined;
  const planner = createDevsquadProposalPlanner({
    task: () => f.task,
    project: () => f.config.projects[0]!,
    acceptance: () => [],
    execute: async (request) => {
      if (request.stage === "plan") captured = request;
      return {
        kind: "completed",
        artifact: "Scoped investigation evidence.\n" + "x".repeat(17000),
        contracts: {},
        findings: [],
      };
    },
  });
  await planner(
    f.queue.get(f.evidence.proposalId).proposal.source,
    f.config,
    new AbortController().signal,
  );
  if (!captured) throw new Error("Real planner did not construct PLAN request");
  const request = captured;
  const definition = f.config.runtime.phaseDefinitions[0]!;
  const record = {
    schemaVersion: 1,
    trust: "trusted-local",
    backendAttested: false,
    invocation: request.invocation,
    intent: request.intent,
    requestDigest: digest(request),
    projectId: request.project.id,
    taskId: request.task.id,
    stage: "plan",
    branch: request.task.branch,
    baseBranch: request.task.baseBranch,
    requestedAgent: definition.agentName,
    configuredDefinitionDigest: definition.definitionDigest,
    requestedModel: definition.model,
    executionControlsDigest: digest(controls),
    configurationRevision: f.config.revision,
  };
  const started = Date.now();
  const launchKey = `local-execution/${digest([f.config.id, request.invocation])}`;
  for (const [index, outcome] of ["reserved", "admitted", "unknown"].entries())
    f.store.compareAndSwap(
      launchKey,
      index,
      { ...record, outcome },
      {
        kind: "fixture-evidence",
        at: new Date(started + index).toISOString(),
      },
    );
  const prompt = buildMultiProjectWorkerPrompt(request, controls);
  const command = copilot(definition.model.id, {
    agent: definition.agentName,
    executionControls: controls,
    fileScopes: f.task.scopes,
    readOnly: true,
  }).buildPrintCommand({ prompt, dangerouslySkipPermissions: false });
  const legacy = ["copilot", "-p", prompt, ...command.process!.args]
    .map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")
    .join(" ");
  const original = fs.readFileSync(f.log, "utf8");
  const text =
    original
      .slice(0, original.indexOf("Git worktree operation failed:"))
      .replace("2026-11-11T20:20:13.062Z", new Date(started + 1).toISOString())
      .replace(`${f.task.id}-specify`, `${f.task.id}-plan`) +
    `Setting up sandbox\nSetting up sandbox done (0.3s)\nAgent started\nCommand failed in sandbox (${legacy}): exec failed: spawn ENAMETOOLONG\n`;
  const log = path.join(
    path.dirname(f.log),
    buildLogFilename(
      f.task.branch,
      undefined,
      `orchestration-api-${f.task.id}-plan`,
    ),
  );
  fs.writeFileSync(log, text);
  return {
    ...f,
    log,
    evidence: {
      ...f.evidence,
      launchKey,
      logDigest: digest(text),
      kind: "prelaunch-plan-command-too-long",
    },
  };
}
it.skipIf(process.platform !== "win32")(
  "settles only the exact bound Windows PLAN spawn failure, preserving its original launch and idempotency",
  async () => {
    const f = await planFixture();
    try {
      const before = f.store.read(f.evidence.launchKey);
      const result = await reconcileUnstartedWorkspacePlanning(
        f.store,
        f.evidence,
      );
      expect(result.status).toBe("unknown");
      expect(result.planningSettlement?.kind).toBe(
        "prelaunch-plan-command-too-long",
      );
      expect(result.diagnostic).toContain("PLAN process did not start");
      expect(f.store.read(f.evidence.launchKey)).toEqual(before);
      expect(
        (await reconcileUnstartedWorkspacePlanning(f.store, f.evidence))
          .planningSettlement,
      ).toEqual(result.planningSettlement);
    } finally {
      f.store.close();
    }
  },
);
it
  .skipIf(process.platform !== "win32")
  .each([
    "request",
    "command",
    "extra-work",
    "truncated",
    "another-unknown",
    "owner",
    "branch",
    "worktree",
    "configuration",
    "admission",
    "digest",
  ])(
  "retains the PLAN hold for ambiguous or stale %s evidence",
  async (change) => {
    const f = await planFixture();
    try {
      let text = fs.readFileSync(f.log, "utf8");
      if (change === "request")
        text = text.replace(
          "Scoped investigation evidence.",
          "Unbound investigation evidence.",
        );
      if (change === "command")
        text = text.replace(
          "'--deny-tool' 'memory'",
          "'--allow-tool' 'memory'",
        );
      if (change === "extra-work") text += "Model invocation completed\n";
      if (change === "truncated") text = text.slice(0, -30);
      if (change === "owner")
        f.store.compareAndSwap(f.ownerKey, 1, { state: "active" }, event());
      if (change === "configuration")
        updateWorkspaceConfiguration(f.store, f.config.revision, (c) => c);
      if (change === "another-unknown")
        f.store.compareAndSwap(
          `local-execution/${digest("other launch")}`,
          0,
          {
            projectId: "api",
            taskId: f.task.id,
            stage: "plan",
            outcome: "unknown",
          },
          event(),
        );
      if (change === "branch")
        f.git(
          "update-ref",
          `refs/heads/${f.task.branch}`,
          f.git(
            "commit-tree",
            "HEAD^{tree}",
            "-p",
            "HEAD",
            "-m",
            "unassessed change",
          ),
        );
      if (change === "worktree")
        fs.mkdirSync(
          path.join(
            f.root,
            ".sandcastle",
            "worktrees",
            f.task.branch.replaceAll("/", "-"),
          ),
          { recursive: true },
        );
      if (change === "admission") {
        const current = f.store.read(f.evidence.launchKey);
        f.store.compareAndSwap(
          f.evidence.launchKey,
          current.version,
          current.value,
          event(),
        );
      }
      fs.writeFileSync(f.log, text);
      f.evidence.logDigest = digest(change === "digest" ? "wrong" : text);
      await expect(
        reconcileUnstartedWorkspacePlanning(f.store, f.evidence),
      ).rejects.toThrow();
      expect(
        f.queue.get(f.evidence.proposalId).proposal.planningSettlement,
      ).toBeUndefined();
    } finally {
      f.store.close();
    }
  },
);
it("settles only independently verified prelaunch failure and preserves original unknown reservation", async () => {
  const f = await fixture();
  try {
    const result = await reconcileUnstartedWorkspacePlanning(
      f.store,
      f.evidence,
    );
    expect(result.status).toBe("unknown");
    expect(result.planningSettlement?.kind).toBe("not-started");
    expect(
      (f.store.read(f.evidence.launchKey).value as { outcome: string }).outcome,
    ).toBe("unknown");
    expect(
      (await reconcileUnstartedWorkspacePlanning(f.store, f.evidence))
        .planningSettlement,
    ).toEqual(result.planningSettlement);
  } finally {
    f.store.close();
  }
});
it.each(["owner", "branch", "model-log", "digest", "worktree"])(
  "rejects ambiguous %s evidence",
  async (change) => {
    const f = await fixture();
    try {
      if (change === "owner")
        f.store.compareAndSwap(f.ownerKey, 1, { state: "active" }, event());
      if (change === "branch")
        f.git(
          "update-ref",
          `refs/heads/${f.task.branch}`,
          f.git(
            "commit-tree",
            "HEAD^{tree}",
            "-p",
            "HEAD",
            "-m",
            "retained work",
          ),
        );
      if (change === "model-log") {
        fs.appendFileSync(f.log, "Model invocation completed\n");
        f.evidence.logDigest = digest(fs.readFileSync(f.log, "utf8"));
      }
      if (change === "digest") f.evidence.logDigest = digest("wrong");
      if (change === "worktree")
        fs.mkdirSync(
          path.join(
            f.root,
            ".sandcastle",
            "worktrees",
            f.task.branch.replaceAll("/", "-"),
          ),
          { recursive: true },
        );
      await expect(
        reconcileUnstartedWorkspacePlanning(f.store, f.evidence),
      ).rejects.toThrow();
      expect(
        f.queue.get(f.evidence.proposalId).proposal.planningSettlement,
      ).toBeUndefined();
    } finally {
      f.store.close();
    }
  },
);
it.each([
  "settled",
  "trailing-model",
  "valid-receipt",
  "edited-branch",
  "missing-footer",
])(
  "reconciles only a settled effect-free invalid receipt: %s",
  async (change) => {
    const f = await fixture();
    try {
      const receipt = {
        kind: "completed",
        artifact: "Investigation, with external facts explicitly unverified.",
        contracts: {},
        findings:
          change === "valid-receipt"
            ? ["Blocked: authenticated inspection unavailable"]
            : [
                {
                  severity: "blocked",
                  evidence: "Authenticated inspection unavailable",
                },
              ],
      };
      const original = fs.readFileSync(f.log, "utf8");
      let text =
        original.slice(0, original.indexOf("Git worktree operation failed:")) +
        `Setting up sandbox\nSetting up sandbox done (0.5s)\nAgent started\n<orchestration-receipt>${JSON.stringify(receipt)}</orchestration-receipt>\nAgent stopped\nCollecting commits\nCollecting commits done (0.1s)\nReached max iterations (1).\nRun complete: reached 1 iteration(s) without completion signal.\n`;
      if (change === "trailing-model") text += "Agent started\n";
      if (change === "missing-footer")
        text = text.slice(0, text.indexOf("Agent stopped"));
      if (change === "edited-branch")
        f.git(
          "update-ref",
          `refs/heads/${f.task.branch}`,
          f.git(
            "commit-tree",
            "HEAD^{tree}",
            "-p",
            "HEAD",
            "-m",
            "unassessed change",
          ),
        );
      fs.writeFileSync(f.log, text);
      const evidence = {
        ...f.evidence,
        kind: "read-only-invalid-receipt",
        logDigest: digest(text),
      };
      if (change !== "settled") {
        await expect(
          reconcileUnstartedWorkspacePlanning(f.store, evidence),
        ).rejects.toThrow();
        expect(
          f.queue.get(evidence.proposalId).proposal.planningSettlement,
        ).toBeUndefined();
        return;
      }
      const result = await reconcileUnstartedWorkspacePlanning(
        f.store,
        evidence,
      );
      expect(result).toMatchObject({
        status: "unknown",
        planningSettlement: { kind: "read-only-invalid-receipt" },
      });
      expect(result.artifacts).toBeUndefined();
      expect(
        (f.store.read(evidence.launchKey).value as { outcome: string }).outcome,
      ).toBe("unknown");
      expect(
        (await reconcileUnstartedWorkspacePlanning(f.store, evidence))
          .planningSettlement,
      ).toEqual(result.planningSettlement);
    } finally {
      f.store.close();
    }
  },
);

async function catalogFixture() {
  const f = await fixture();
  const error =
    "Microsoft 365 Copilot model catalog authentication is unavailable. Sign in again or check your organization's access requirements.";
  const original = fs.readFileSync(f.log, "utf8");
  const text =
    original.slice(0, original.indexOf("Git worktree operation failed:")) +
    [
      "Setting up sandbox",
      "Setting up sandbox done (0.3s)",
      "Agent started",
      "Agent invocation failed: copilot exited with code 1:",
      "Warning: C:\\Users\\fixture\\.copilot\\agents\\devsquad.specify.agent.md: unknown field ignored: handoffs",
      "Error: Failed to load models",
      "",
      `Error: ${error}`,
      "",
      "Copilot could not retrieve the list of available models.",
      "",
      "To resolve this, try the following:",
      "  \u2022 If you set COPILOT_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN, verify it is a user token with Copilot access, or unset it to use your Copilot CLI login",
      "  \u2022 Start 'copilot' and run the '/login' command to re-authenticate",
      "  \u2022 Run 'gh auth status' to check your current authentication status",
      "  \u2022 If the problem persists, retry later or contact support",
      "",
      "",
    ].join("\n");
  fs.writeFileSync(f.log, text);
  const diagnosticPath = path.join(
    f.root,
    "process-1794428414062-2147483647.log",
  );
  const messages = [
    "No model backend (auth, legacy provider, or BYOK registry) available, skipping custom agents load",
    `dynamic context: flag=false, repo=org/api, branch=${f.task.branch}`,
    '[rust:rt_model_provider_catalog::loki_provider] Microsoft 365 model discovery could not acquire an inference credential {"stage":"credential_resolution","operation":"discovery","reason":"no_inference_bearer"}',
    `Error loading models: Error: ${error}`,
    "runHeadlessMode: operation=prompt, succeeded=false",
    "runHeadlessMode: exiting with code 1",
    "[shutdown] Shutdown complete",
  ];
  const diagnostic =
    messages
      .map(
        (message, index) =>
          `${new Date(1794428414062 + index).toISOString()} [DEBUG] ${message}`,
      )
      .join("\n") + "\n";
  fs.writeFileSync(diagnosticPath, diagnostic);
  return {
    ...f,
    diagnostic,
    diagnosticPath,
    evidence: {
      ...f.evidence,
      kind: "pre-model-catalog-authentication",
      logDigest: digest(text),
      catalogLog: { path: diagnosticPath, digest: digest(diagnostic) },
    },
  };
}

it.each(["ordered", "asynchronous-shutdown"])(
  "settles a proven pre-model catalog failure without replay, approval or replacing the unknown journal: %s",
  async (logging) => {
    const f = await catalogFixture();
    try {
      if (logging === "asynchronous-shutdown") {
        const diagnostic = f.diagnostic.replace(
          "2026-11-11T20:20:14.068Z [DEBUG] [shutdown] Shutdown complete",
          [
            "2026-11-11T20:20:14.067Z [DEBUG] Shutdown worker complete",
            "2026-11-11T20:20:14.066Z [DEBUG] Shutdown background complete",
            "2026-11-11T20:20:14.068Z [DEBUG] [shutdown] Shutdown complete",
          ].join("\n"),
        );
        fs.writeFileSync(f.diagnosticPath, diagnostic);
        f.evidence.catalogLog.digest = digest(diagnostic);
      }
      const launch = f.store.read(f.evidence.launchKey);
      const result = await reconcileUnstartedWorkspacePlanning(
        f.store,
        f.evidence,
      );
      expect(result).toMatchObject({
        status: "unknown",
        diagnostic: expect.stringContaining(
          "Microsoft 365 catalog authentication is unavailable",
        ),
        planningSettlement: { kind: "pre-model-catalog-authentication" },
      });
      expect(result.artifacts).toBeUndefined();
      expect(result.approval).toBeUndefined();
      expect(f.store.read(f.evidence.launchKey)).toEqual(launch);
      expect(f.queue.ingest(intakeTestItem(), 2)).toEqual(result);
      let invocations = 0;
      await expect(
        f.queue.plan(
          result.id,
          async () => {
            invocations++;
            throw new Error("must never replay");
          },
          new AbortController().signal,
        ),
      ).resolves.toEqual(result);
      expect(invocations).toBe(0);
      f.store.close();
      f.store = new OrchestrationWorkspaceStore(
        path.join(f.root, "fixture.sqlite"),
      );
      expect(
        (await reconcileUnstartedWorkspacePlanning(f.store, f.evidence))
          .planningSettlement,
      ).toEqual(result.planningSettlement);
      expect(f.store.read(f.evidence.launchKey)).toEqual(launch);
    } finally {
      f.store.close();
    }
  },
);

// PID 4 is the Windows System process; unelevated probes are denied.
const nativeDenied = (() => {
  if (process.platform !== "win32") return false;
  try {
    process.kill(4, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
})();

it.each([
  "live",
  "EPERM",
  "EACCES",
  ...(nativeDenied ? (["native-denied"] as const) : []),
] as const)(
  "never treats an active or permission-denied original Copilot process as exited: %s",
  async (probe) => {
    const f = await catalogFixture();
    try {
      const pid = { live: process.pid, "native-denied": 4 }[
        probe as "live" | "native-denied"
      ];
      if (pid !== undefined) {
        const probedPath = path.join(
          f.root,
          `process-1794428414062-${pid}.log`,
        );
        fs.copyFileSync(f.diagnosticPath, probedPath);
        f.evidence.catalogLog.path = probedPath;
      } else {
        const kill = process.kill.bind(process);
        vi.spyOn(process, "kill").mockImplementation((target, signal) => {
          if (target === 2147483647 && signal === 0)
            throw Object.assign(new Error(`kill ${probe}`), { code: probe });
          return kill(target, signal);
        });
      }
      const launch = f.store.read(f.evidence.launchKey);
      const attempt = reconcileUnstartedWorkspacePlanning(f.store, f.evidence);
      if (probe === "live")
        await expect(attempt).rejects.toThrow(
          "Original Copilot process may still be active",
        );
      else
        await expect(attempt).rejects.toMatchObject({
          code: probe === "native-denied" ? "EPERM" : probe,
        });
      expect(f.store.read(f.evidence.launchKey)).toEqual(launch);
      expect(
        f.queue.get(f.evidence.proposalId).proposal.planningSettlement,
      ).toBeUndefined();
      expect(
        f.store.read(`planning-settlement/${f.evidence.proposalId}`).value,
      ).toBeNull();
    } finally {
      vi.restoreAllMocks();
      f.store.close();
    }
  },
);

it.each([
  "missing-diagnostic",
  "diagnostic-digest",
  "diagnostic-truncated",
  "host-truncated",
  "host-header-output",
  "host-model-output",
  "diagnostic-model-work",
  "diagnostic-tool-work",
  "diagnostic-mixed-invocations",
  "wrong-branch",
  "wrong-repository",
  "wrong-time",
  "diagnostic-marker-time",
  "diagnostic-outside-process",
  "wrong-exit",
  "active-process",
  "active-owner",
  "reserved-operation",
  "stale-configuration",
  "stale-launch",
  "changed-branch",
  "retained-worktree",
])(
  "retains the unknown outcome with insufficient catalog evidence: %s",
  async (change) => {
    const f = await catalogFixture();
    try {
      let diagnostic = f.diagnostic;
      if (change === "diagnostic-truncated")
        diagnostic = diagnostic.slice(
          0,
          diagnostic.indexOf("[shutdown] Shutdown complete"),
        );
      if (change === "diagnostic-model-work")
        diagnostic = diagnostic.replace(
          "dynamic context:",
          "Model invocation completed\n2026-11-11T20:20:14.062Z [DEBUG] dynamic context:",
        );
      if (change === "diagnostic-tool-work")
        diagnostic = diagnostic.replace(
          "dynamic context:",
          "tool.execution_start\n2026-11-11T20:20:14.062Z [DEBUG] dynamic context:",
        );
      if (change === "diagnostic-mixed-invocations") diagnostic += f.diagnostic;
      if (change === "wrong-branch")
        diagnostic = diagnostic.replace(f.task.branch, "other-branch");
      if (change === "wrong-repository")
        diagnostic = diagnostic.replace("org/api", "other/repository");
      if (change === "wrong-time")
        diagnostic = diagnostic.replaceAll("20:20:14", "20:19:14");
      if (change === "diagnostic-marker-time")
        diagnostic = diagnostic.replace("20:20:14.067Z", "20:20:14.065Z");
      if (change === "diagnostic-outside-process")
        diagnostic = diagnostic.replace(
          "2026-11-11T20:20:14.068Z",
          "2026-11-11T20:20:14.067Z [DEBUG] Outside invocation\n2026-11-11T20:21:14.068Z [DEBUG] Outside invocation\n2026-11-11T20:20:14.068Z",
        );
      if (change === "wrong-exit")
        diagnostic = diagnostic.replace(
          "exiting with code 1",
          "exiting with code 0",
        );
      fs.writeFileSync(f.diagnosticPath, diagnostic);
      f.evidence.catalogLog.digest =
        change === "diagnostic-digest" ? digest("wrong") : digest(diagnostic);
      if (change === "missing-diagnostic") fs.rmSync(f.diagnosticPath);
      if (change === "host-truncated") {
        const text = fs.readFileSync(f.log, "utf8");
        fs.writeFileSync(f.log, text.slice(0, text.indexOf("To resolve this")));
      }
      if (change === "host-header-output")
        fs.writeFileSync(
          f.log,
          fs
            .readFileSync(f.log, "utf8")
            .replace(
              "Setting up sandbox",
              "Unassessed outputSetting up sandbox",
            ),
        );
      if (change === "host-model-output")
        fs.appendFileSync(
          f.log,
          "<orchestration-receipt>{}</orchestration-receipt>\n",
        );
      f.evidence.logDigest = digest(fs.readFileSync(f.log, "utf8"));
      if (change === "active-process") {
        const activePath = path.join(
          f.root,
          `process-1794428414062-${process.pid}.log`,
        );
        fs.copyFileSync(f.diagnosticPath, activePath);
        f.evidence.catalogLog.path = activePath;
      }
      if (change === "active-owner")
        f.store.compareAndSwap(f.ownerKey, 1, { state: "active" }, event());
      if (change === "reserved-operation")
        f.store.compareAndSwap(
          `service-operations/${orchestrationServiceDigest("fixture")}`,
          0,
          {
            active: [
              {
                id: "unsettled",
                intentDigest: digest("unsettled"),
                passId: "fixture",
                projectId: "api",
                action: "read-item",
              },
            ],
            completed: 0,
          },
          event(),
        );
      if (change === "stale-configuration")
        updateWorkspaceConfiguration(
          f.store,
          2,
          (configuration) => configuration,
        );
      if (change === "stale-launch") {
        const launch = f.store.read(f.evidence.launchKey);
        f.store.compareAndSwap(
          f.evidence.launchKey,
          launch.version,
          { ...(launch.value as object), configurationRevision: 1 },
          event(),
        );
      }
      if (change === "changed-branch") {
        f.git("commit", "--allow-empty", "-m", "unassessed change");
        f.git("branch", "-f", f.task.branch, "HEAD");
      }
      if (change === "retained-worktree")
        fs.mkdirSync(
          path.join(
            f.root,
            ".sandcastle",
            "worktrees",
            f.task.branch.replaceAll("/", "-"),
          ),
          { recursive: true },
        );
      await expect(
        reconcileUnstartedWorkspacePlanning(f.store, f.evidence),
      ).rejects.toThrow();
      expect(
        f.queue.get(f.evidence.proposalId).proposal.planningSettlement,
      ).toBeUndefined();
      expect(
        f.store.read(`planning-settlement/${f.evidence.proposalId}`).value,
      ).toBeNull();
    } finally {
      f.store.close();
    }
  },
);
