import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import {
  retainInterruptedWorkspaceImplementation,
  verifyInterruptedCreditStop,
} from "./OrchestrationImplementationRetention.js";
import {
  OrchestrationWorkspaceStore,
  initializeWorkspace,
  updateWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import {
  createOrchestrationProposalQueue,
  implementationRetentionKey,
  priorProposalExecutionHold,
} from "./OrchestrationProposal.js";
import {
  intakeTestArtifacts,
  intakeTestItem,
} from "./OrchestrationProposal.test.js";
import {
  createOrchestrationNativeTick,
  createOrchestrationProposalTask,
  type OrchestrationNativeTickContext,
} from "./OrchestrationNativeHost.js";
import { evaluateOrchestrationFocus } from "./OrchestrationFocus.js";
import {
  digest,
  parseOrchestrationCatalog,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import {
  INTERRUPTED_INVOCATION_REASON,
  MultiProjectJournal,
} from "./MultiProjectJournal.js";
import { buildMultiProjectWorkerPrompt } from "./MultiProjectWorker.js";
import { orchestrationServiceDigest } from "./OrchestrationOperations.js";
import { buildLogFilename } from "./run.js";
import { retainedNativeReservationContinuation } from "./OrchestrationNativeDispatch.js";

// Real git/process fixtures can exceed the 5s default under load. A timed-out
// body keeps running with ledger.sqlite open, so afterEach then hits EBUSY.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const roots: string[] = [];
const handles: { close(): void }[] = [];
// Close every SQLite handle before deleting its directory, even when a test
// failed before its own finally; Windows cannot unlink an open ledger.
function track<T extends { close(): void }>(handle: T): T {
  const close = handle.close.bind(handle);
  let open = true;
  handle.close = () => {
    if (!open) return;
    open = false;
    close();
  };
  handles.push(handle);
  return handle;
}
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
afterEach(() => {
  vi.restoreAllMocks();
  for (const handle of handles.splice(0)) handle.close();
  for (const root of roots.splice(0))
    fs.rmSync(root, { force: true, recursive: true });
});
async function fixture(options: { interruptedReason?: string } = {}) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "implementation-retention-"),
  );
  roots.push(root);
  const repositoryRoot = path.join(root, "repo");
  fs.mkdirSync(path.join(repositoryRoot, "src"), { recursive: true });
  fs.writeFileSync(path.join(repositoryRoot, "src", "code.ts"), "original\n");
  const gitAt = (directory: string, ...args: string[]) =>
    execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const git = (...args: string[]) => gitAt(repositoryRoot, ...args);
  git("init", "-b", "main");
  git("config", "user.email", "fixture@example.test");
  git("config", "user.name", "Fixture");
  git("config", "core.autocrlf", "false");
  git("add", "src/code.ts");
  git("commit", "-m", "base");
  const baseRevision = git("rev-parse", "HEAD");
  const database = path.join(root, "ledger.sqlite");
  const store = track(new OrchestrationWorkspaceStore(database));
  initializeWorkspace(store, "fixture");
  const config = updateWorkspaceConfiguration(store, 1, (c) => ({
    ...c,
    projects: [
      {
        id: "api",
        repositoryRoot,
        mode: "individual",
        hub: { kind: "github", repository: "org/api" },
      },
    ],
    discovery: [
      {
        id: "github",
        projectId: "api",
        hub: { kind: "github", repository: "org/api" },
        selector: { assignedTo: "fixture" },
        authentication: {
          kind: "github-cli",
          account: "fixture",
          allowedAccounts: ["fixture"],
        },
        pageSize: 10,
        maxPages: 1,
        includeReviewFeedback: false,
        includeDependencies: true,
        workflow: { kind: "github-labels", approver: "fixture" },
      },
    ],
    taskTemplates: [
      {
        id: "code",
        projectId: "api",
        title: "Scoped correction",
        brief: "Fix scoped code",
        branch: "orchestration/code",
        baseBranch: "main",
        scopes: ["src/code.ts"],
        dependsOn: [],
        requiresContracts: [],
        providesContracts: [],
        labels: [],
        acceptance: [{ label: "regression", command: "trusted" }],
      },
    ],
    runtime: {
      ...c.runtime,
      executionControls: {
        profile: "local-files",
        maxAiCredits: 30,
        maxAutopilotContinues: 0,
        timeoutMs: 2000,
        disabledMcpServers: ["fixture"],
      },
      phaseDefinitions: [
        {
          stage: "implement",
          agentName: "devsquad.implement",
          definitionPath: path.join(root, "implement.agent.md"),
          definitionDigest: digest("definition"),
          model: { id: "fixture-model", family: "fixture" },
        },
      ],
    },
  }));
  const queue = createOrchestrationProposalQueue({
    store,
    namespace: config.id,
  });
  const observed = queue.ingest(intakeTestItem(), config.revision);
  const planned = await queue.plan(
    observed.id,
    async () => intakeTestArtifacts,
    new AbortController().signal,
  );
  const proposal = queue.review({
    proposalId: planned.id,
    proposalDigest: planned.digest!,
    sourceRevision: planned.sourceRevision,
    configurationRevision: config.revision,
    decision: "approve",
  });
  await queue.execute(
    { proposalId: proposal.id, configurationRevision: config.revision },
    {
      authorize: () => true,
      refresh: async (item) => item,
      dispatch: async () => ({ receipt: "fixture-admission" }),
    },
    new AbortController().signal,
  );
  const template = config.taskTemplates[0]!;
  const binding = {
    proposalId: proposal.id,
    proposalDigest: proposal.digest,
    sourceRevision: proposal.sourceRevision,
    configurationRevision: config.revision,
    source: proposal.source,
    artifacts: proposal.artifacts,
    approval: proposal.approval,
    template,
  };
  const task = {
    ...createOrchestrationProposalTask(
      template,
      proposal.source,
      config.revision,
    ),
    sourceItem: {
      provider: "github",
      id: proposal.source.id,
      url: proposal.source.url,
      cause: {
        recordKey: `native-proposal:${digest(binding)}`,
        recordVersion: 1,
        recordDigest: digest(binding),
      },
    },
  };
  const catalog = parseOrchestrationCatalog({
    id: `native-${digest([config.id, proposal.id]).slice(0, 32)}`,
    projects: config.projects,
    tasks: [task],
  });
  const worktree = path.join(
    repositoryRoot,
    ".sandcastle",
    "worktrees",
    catalog.tasks[0]!.branch.replaceAll("/", "-"),
  );
  git("worktree", "add", "-b", catalog.tasks[0]!.branch, worktree, "main");
  const content = "partially edited\n";
  fs.writeFileSync(path.join(worktree, "src", "code.ts"), content);
  const payload = {
    stage: "implement" as const,
    project: { id: "api", repositoryRoot },
    task: catalog.tasks[0]!,
    artifacts: {},
    contracts: {},
    revision: baseRevision,
    baseRevision,
    failures: [],
  };
  const request: OrchestrationWorkerRequest = {
    ...payload,
    invocation: randomUUID(),
    intent: digest(payload),
  };
  const journal = track(new MultiProjectJournal(database));
  const lease = journal.claim(30_000);
  journal.initialize(catalog, lease);
  const initial = journal.states(catalog.id)[0]!;
  journal.checkpoint(
    catalog.id,
    lease,
    initial,
    {
      ...initial,
      status: "unknown",
      stage: "implement",
      revision: baseRevision,
      baseRevision,
      invocation: request.invocation,
      intent: request.intent,
      ...(options.interruptedReason
        ? { reason: options.interruptedReason }
        : {}),
    },
    "fixture-interrupted",
    options.interruptedReason ? "blocked" : "unknown",
  );
  journal.release(lease);
  const before = journal.events(catalog.id);
  journal.close();
  const put = (key: string, value: unknown, at = "2026-01-01T00:00:10.000Z") =>
    store.compareAndSwap(key, store.read(key).version, value, {
      kind: "fixture",
      at,
    });
  put(`native-dispatch-index/${digest(config.id)}`, [
    { schemaVersion: 1, proposal, template, catalog },
  ]);
  const ownerKey = `service-owner/${orchestrationServiceDigest(config.id)}`;
  put(ownerKey, { state: "released" });
  const definition = config.runtime.phaseDefinitions[0]!;
  const launch = {
    outcome: "unknown",
    stage: "implement",
    invocation: request.invocation,
    intent: request.intent,
    requestDigest: digest(request),
    branch: catalog.tasks[0]!.branch,
    baseBranch: "main",
    projectId: "api",
    taskId: catalog.tasks[0]!.id,
    configurationRevision: config.revision,
    requestedAgent: definition.agentName,
    configuredDefinitionDigest: definition.definitionDigest,
    requestedModel: definition.model,
    executionControlsDigest: digest(config.runtime.executionControls),
  };
  const launchKey = `local-execution/${digest([config.id, request.invocation])}`;
  put(
    launchKey,
    { ...launch, outcome: "reserved" },
    "2026-01-01T00:00:00.000Z",
  );
  put(
    launchKey,
    { ...launch, outcome: "admitted" },
    "2026-01-01T00:00:01.000Z",
  );
  put(launchKey, launch, "2026-01-01T00:00:10.000Z");
  const sessionId = randomUUID();
  const event = (type: string, data: unknown, timestamp: string) => ({
    type,
    data,
    timestamp,
  });
  const events = [
    event(
      "session.start",
      {
        sessionId,
        selectedModel: "fixture-model",
        context: {
          cwd: worktree,
          gitRoot: worktree,
          branch: request.task.branch,
        },
      },
      "2026-01-01T00:00:03.000Z",
    ),
    event(
      "user.message",
      {
        content: buildMultiProjectWorkerPrompt(
          request,
          config.runtime.executionControls,
        ),
      },
      "2026-01-01T00:00:04.000Z",
    ),
    event(
      "assistant.message",
      {
        content: "",
        model: "fixture-model",
        providerId: "copilot",
        apiCallId: randomUUID(),
      },
      "2026-01-01T00:00:05.000Z",
    ),
    event(
      "tool.execution_start",
      { toolName: "apply_patch" },
      "2026-01-01T00:00:06.000Z",
    ),
    event(
      "session.warning",
      {
        warningType: "session_limits",
        message:
          "Session limit reached (30.21/30 AI credits used). Future model calls will stop unless the session limit is increased or removed.",
      },
      "2026-01-01T00:00:07.000Z",
    ),
    event(
      "session.shutdown",
      {
        accountingSnapshot: {
          aiCreditsStatus: "complete",
          totalNanoAiu: 30_206_480_000,
        },
      },
      "2026-01-01T00:00:08.000Z",
    ),
  ];
  const session = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const processLogFilename = `process-${Date.parse("2026-01-01T00:00:02.000Z")}-12345.log`;
  const processLog =
    [
      `2026-01-01T00:00:08.100Z [INFO] Closing session ${sessionId}`,
      `2026-01-01T00:00:08.200Z [DEBUG] [close] ${sessionId} writer.dispose at=2ms`,
      `2026-01-01T00:00:08.200Z [DEBUG] [close] ${sessionId} session.dispose at=2ms`,
      `2026-01-01T00:00:08.300Z [DEBUG] [close] ${sessionId} done at=3ms`,
      "2026-01-01T00:00:09.000Z [DEBUG] [shutdown] Shutdown complete",
    ].join("\n") + "\n";
  const hostLog =
    [
      "--- Run started: 2026-01-01T00:00:01.100Z ---",
      "Sandcastle Run",
      `  Agent: orchestration-api-${request.task.id}-implement`,
      "  Sandbox: no-sandbox",
      "  Max iterations: 1",
      `  Branch: ${request.task.branch}`,
      "Iteration 1/1",
      "Setting up sandbox",
      "Setting up sandbox done (0.3s)",
      "Agent started",
      "Agent stopped",
      "Collecting commits",
      "Collecting commits done (0.6s)",
      "Reached max iterations (1).",
      "Run complete: reached 1 iteration(s) without completion signal.",
    ].join("\n") + "\n";
  const home = path.join(root, "home");
  const sessionPath = path.join(
    home,
    ".copilot",
    "session-state",
    sessionId,
    "events.jsonl",
  );
  const processPath = path.join(home, ".copilot", "logs", processLogFilename);
  const hostPath = path.join(
    repositoryRoot,
    ".sandcastle",
    "logs",
    buildLogFilename(
      request.task.branch,
      undefined,
      `orchestration-api-${request.task.id}-implement`,
    ),
  );
  for (const [filename, value] of [
    [sessionPath, session],
    [processPath, processLog],
    [hostPath, hostLog],
  ]) {
    fs.mkdirSync(path.dirname(filename!), { recursive: true });
    fs.writeFileSync(filename!, value!);
  }
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("not running"), { code: "ESRCH" });
  });
  const evidence = {
    proposalId: proposal.id,
    launchKey,
    launchVersion: 3,
    launchDigest: digest(launch),
    hostLogDigest: digest(hostLog),
    sessionId,
    sessionDigest: hash(session),
    processLogFilename,
    processLogDigest: hash(processLog),
    baseRevision,
    files: [{ path: "src/code.ts", sha256: hash(content) }],
  };
  return {
    database,
    store,
    config,
    catalog,
    request,
    evidence,
    worktree,
    gitAt,
    before,
    ownerKey,
    put,
    events,
    processLog,
    processPath,
    session,
  };
}
it("retains exact charged partial edits idempotently without changing unknown history, approval or the proposal hold", async () => {
  const f = await fixture();
  try {
    const queueBefore = f.store.read(`intake:queue:${digest(f.config.id)}`);
    const launchBefore = f.store.read(f.evidence.launchKey);
    const first = await retainInterruptedWorkspaceImplementation(
      f.database,
      f.evidence,
    );
    expect(first).toMatchObject({
      state: "retained-partial-effects",
      originalOutcome: "unknown",
      requiresFreshPlanApproval: true,
    });
    expect(f.gitAt(f.worktree, "show", `${first.revision}:src/code.ts`)).toBe(
      "partially edited",
    );
    expect(
      await retainInterruptedWorkspaceImplementation(f.database, f.evidence),
    ).toEqual(first);
    expect(f.store.read(`intake:queue:${digest(f.config.id)}`)).toEqual(
      queueBefore,
    );
    expect(f.store.read(f.evidence.launchKey)).toEqual(launchBefore);
    const journal = track(new MultiProjectJournal(f.database));
    expect(journal.events(f.catalog.id)).toEqual(f.before);
    expect(journal.states(f.catalog.id)[0]!.status).toBe("unknown");
    journal.close();
  } finally {
    f.store.close();
  }
});
it("probes the real original Copilot process: holds while it lives, retains once after it exits", async () => {
  const f = await fixture();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  try {
    await once(child, "spawn");
    vi.mocked(process.kill).mockRestore();
    expect(() => process.kill(child.pid!, 0)).not.toThrow();
    const livePath = path.join(
      path.dirname(f.processPath),
      f.evidence.processLogFilename.replace(/-\d+\.log$/, `-${child.pid}.log`),
    );
    fs.renameSync(f.processPath, livePath);
    const evidence = {
      ...f.evidence,
      processLogFilename: path.basename(livePath),
    };
    const retentionKey = implementationRetentionKey(
      f.config.id,
      evidence.proposalId,
    );
    const branchRef = `refs/heads/${f.request.task.branch}`;
    const checkout = () => ({
      ref: f.gitAt(f.worktree, "symbolic-ref", "--quiet", "HEAD"),
      head: f.gitAt(f.worktree, "rev-parse", "HEAD"),
      tip: f.gitAt(f.worktree, "rev-parse", branchRef),
    });
    const before = checkout();
    expect(before).toEqual({
      ref: branchRef,
      head: evidence.baseRevision,
      tip: evidence.baseRevision,
    });
    const branchBefore = before.head;
    await expect(
      retainInterruptedWorkspaceImplementation(f.database, evidence),
    ).rejects.toThrow("Original Copilot process may still be active");
    expect(checkout()).toEqual(before);
    expect(
      fs.readFileSync(path.join(f.worktree, "src", "code.ts"), "utf8"),
    ).toBe("partially edited\n");
    expect(f.store.read(retentionKey).value).toBeNull();

    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    expect(() => process.kill(child.pid!, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
    const retained = await retainInterruptedWorkspaceImplementation(
      f.database,
      evidence,
    );
    expect(retained).toMatchObject({ state: "retained-partial-effects" });
    expect(checkout()).toEqual({
      ref: branchRef,
      head: retained.revision,
      tip: retained.revision,
    });
    expect(
      f.gitAt(f.worktree, "rev-list", "--count", `${branchBefore}..HEAD`),
    ).toBe("1");
    expect(
      f.gitAt(f.worktree, "show", `${retained.revision}:src/code.ts`),
    ).toBe("partially edited");
    expect(f.store.read(retentionKey).value).not.toBeNull();
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    f.store.close();
  }
});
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
it("never treats a permission-denied original Copilot process probe as exited", async () => {
  const f = await fixture();
  try {
    const retentionKey = implementationRetentionKey(
      f.config.id,
      f.evidence.proposalId,
    );
    const head = () => f.gitAt(f.worktree, "rev-parse", "HEAD");
    const before = head();
    const refused = async (
      evidence: typeof f.evidence,
      code: "EPERM" | "EACCES",
    ) => {
      await expect(
        retainInterruptedWorkspaceImplementation(f.database, evidence),
      ).rejects.toMatchObject({ code });
      expect(f.store.read(retentionKey).value).toBeNull();
      expect(head()).toBe(before);
      expect(
        fs.readFileSync(path.join(f.worktree, "src", "code.ts"), "utf8"),
      ).toBe("partially edited\n");
    };
    for (const code of ["EPERM", "EACCES"] as const) {
      vi.mocked(process.kill).mockImplementation(() => {
        throw Object.assign(new Error(`kill ${code}`), { code });
      });
      await refused(f.evidence, code);
    }
    vi.mocked(process.kill).mockRestore();
    if (nativeDenied) {
      const deniedPath = path.join(
        path.dirname(f.processPath),
        f.evidence.processLogFilename.replace(/-\d+\.log$/, "-4.log"),
      );
      fs.renameSync(f.processPath, deniedPath);
      await refused(
        { ...f.evidence, processLogFilename: path.basename(deniedPath) },
        "EPERM",
      );
    }
  } finally {
    f.store.close();
  }
});
async function continuationHarness(f: Awaited<ReturnType<typeof fixture>>) {
  const retained = await retainInterruptedWorkspaceImplementation(
    f.database,
    f.evidence,
  );
  const next = updateWorkspaceConfiguration(
    f.store,
    f.config.revision,
    (c) => ({
      ...c,
      taskTemplates: c.taskTemplates.map((task) => ({
        ...task,
        baseBranch: retained.revision,
      })),
      focus: {
        ...c.focus,
        mode: "execute",
        projectIds: ["api"],
        permissions: (["discover", "investigate", "implement"] as const).map(
          (action) => ({
            projectId: "api",
            action,
          }),
        ),
      },
    }),
  );
  const queue = createOrchestrationProposalQueue({
    store: f.store,
    namespace: next.id,
  });
  const item = intakeTestItem();
  const raw = {
    number: 1,
    html_url: item.url,
    title: item.title,
    body: item.body,
    state: "open",
    updated_at: item.updatedAt,
    assignees: [{ login: "fixture" }],
    labels: [],
  };
  const planner = vi.fn(async () => ({
    ...intakeTestArtifacts,
    plan: "Continue the preserved partial correction and verify the actual retained implementation.",
  }));
  const dispatch = vi.fn(async () => ({
    receipt: "fixture fresh admission, not completion",
  }));
  const context: OrchestrationNativeTickContext = {
    configuration: next,
    store: f.store,
    signal: new AbortController().signal,
    operations: {
      async perform(_request, execute) {
        return {
          state: "ready",
          value: await execute(new AbortController().signal),
        };
      },
    },
  };
  const tick = createOrchestrationNativeTick({
    evaluateFocus: evaluateOrchestrationFocus,
    planner,
    dispatch,
    transport: () => async (request) => ({
      status: 200,
      body: request.url.includes("/dependencies/blocked_by")
        ? []
        : request.url.includes("/issues/1")
          ? raw
          : request.url.includes("/issues?")
            ? [raw]
            : { full_name: "org/api" },
    }),
  });
  expect((await tick(context)).diagnostics).toEqual([]);
  const planned = queue
    .list()
    .find(
      (entry) => entry.proposal.configurationRevision === next.revision,
    )!.proposal;
  return { retained, next, queue, planner, dispatch, context, tick, planned };
}
it("continues from the retained bytes only on a newly revisioned identical scope and fresh plan approval", async () => {
  const f = await fixture();
  try {
    const { retained, next, queue, planner, dispatch, context, tick, planned } =
      await continuationHarness(f);
    const peers = () => queue.list().map((entry) => entry.proposal);
    expect(planner).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(planned.status).toBe("ready");
    expect(priorProposalExecutionHold(planned, peers())).toBeTruthy();
    expect(
      priorProposalExecutionHold(planned, peers(), {
        configuration: next,
        store: f.store,
      }),
    ).toBeUndefined();
    expect(planned.approval).toBeUndefined();
    const original = queue.get(f.evidence.proposalId).proposal;
    expect(() =>
      queue.review({
        proposalId: planned.id,
        proposalDigest: original.digest!,
        sourceRevision: original.sourceRevision,
        configurationRevision: original.configurationRevision,
        decision: "approve",
      }),
    ).toThrow("Stale proposal review");
    const approved = queue.review({
      proposalId: planned.id,
      proposalDigest: planned.digest!,
      sourceRevision: planned.sourceRevision,
      configurationRevision: next.revision,
      decision: "approve",
    });
    expect(approved.approval?.proposalDigest).not.toBe(
      original.approval?.proposalDigest,
    );
    for (let reopen = 0; reopen < 2; reopen++) {
      const journal = track(new MultiProjectJournal(f.database));
      try {
        const reservation = journal.allReservations()[0]!;
        const continuation = () =>
          retainedNativeReservationContinuation(
            f.store,
            next,
            approved,
            journal,
            reservation,
          );
        expect(continuation()).toContain("retained-partial-effects:");
        expect(
          retainedNativeReservationContinuation(
            f.store,
            next,
            { ...approved, approval: undefined },
            journal,
            reservation,
          ),
        ).toBeNull();
        expect(
          retainedNativeReservationContinuation(
            f.store,
            next,
            approved,
            journal,
            { ...reservation, key: "api:another-task" },
          ),
        ).toBeNull();
        expect(
          retainedNativeReservationContinuation(
            {
              read: (key) => {
                const record = f.store.read(key);
                return key === f.evidence.launchKey
                  ? { ...record, version: record.version + 1 }
                  : record;
              },
            },
            next,
            approved,
            journal,
            reservation,
          ),
        ).toBeNull();
        const states = vi.spyOn(journal, "states");
        states.mockReturnValue(
          journal
            .events(f.catalog.id)
            .slice(-1)
            .map(({ state }) => ({
              ...state,
              reason: "Fixture changed original state",
            })),
        );
        expect(continuation()).toBeNull();
        states.mockRestore();
        expect(journal.events(f.catalog.id)).toEqual(f.before);
      } finally {
        journal.close();
      }
    }
    await tick(context);
    await tick(context);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(queue.get(approved.id).proposal.status).toBe("dispatched");
    const task = createOrchestrationProposalTask(
      next.taskTemplates[0]!,
      approved.source,
      next.revision,
    );
    const freshTree = path.join(
      next.projects[0]!.repositoryRoot,
      ".sandcastle",
      "worktrees",
      task.branch.replaceAll("/", "-"),
    );
    f.gitAt(
      next.projects[0]!.repositoryRoot,
      "worktree",
      "add",
      "-b",
      task.branch,
      freshTree,
      task.baseBranch,
    );
    expect(f.gitAt(freshTree, "rev-parse", "HEAD")).toBe(retained.revision);
    expect(
      fs.readFileSync(path.join(freshTree, "src", "code.ts"), "utf8"),
    ).toBe("partially edited\n");
    expect(f.gitAt(f.worktree, "rev-parse", "HEAD")).toBe(retained.revision);
    expect(queue.get(original.id).proposal).toEqual(original);
  } finally {
    f.store.close();
  }
});
it.each([
  ["rejected continuation", undefined],
  ["cancelled pass without fresh approval", INTERRUPTED_INVOCATION_REASON],
] as const)(
  "never relaunches retained work after a %s across reopens",
  async (mode, interruptedReason) => {
    const f = await fixture({ interruptedReason });
    try {
      const { retained, next, queue, dispatch, context, tick, planned } =
        await continuationHarness(f);
      const decided =
        mode === "rejected continuation"
          ? queue.review({
              proposalId: planned.id,
              proposalDigest: planned.digest!,
              sourceRevision: planned.sourceRevision,
              configurationRevision: next.revision,
              decision: "reject",
            })
          : planned;
      expect(decided.status).toBe(
        mode === "rejected continuation" ? "rejected" : "ready",
      );
      expect(decided.approval).toBeUndefined();
      const branch = f.catalog.tasks[0]!.branch;
      const snapshot = () => ({
        retention: f.store.read(
          implementationRetentionKey(next.id, f.evidence.proposalId),
        ),
        launches: f.store.inspectRecords("local-execution/"),
        limits: f.store.inspectRecords("native-issue-limits/"),
        symbolic: f.gitAt(f.worktree, "symbolic-ref", "HEAD"),
        head: f.gitAt(f.worktree, "rev-parse", "HEAD"),
        branch: f.gitAt(f.worktree, "rev-parse", `refs/heads/${branch}`),
        bytes: fs.readFileSync(path.join(f.worktree, "src", "code.ts"), "utf8"),
        reservations: (() => {
          const journal = track(new MultiProjectJournal(f.database));
          try {
            return {
              reservations: journal.allReservations(),
              events: journal.events(f.catalog.id),
            };
          } finally {
            journal.close();
          }
        })(),
      });
      const before = snapshot();
      expect(before.retention.value).toMatchObject({ state: "retained" });
      expect(before.head).toBe(retained.revision);
      expect(before.branch).toBe(retained.revision);
      expect(before.symbolic).toBe(`refs/heads/${branch}`);
      expect(before.reservations.events).toEqual(f.before);
      for (let reopen = 0; reopen < 2; reopen++) {
        const journal = track(new MultiProjectJournal(f.database));
        try {
          const reservation = journal.allReservations()[0]!;
          const state = journal.states(f.catalog.id)[0]!;
          expect(state.status).toBe("unknown");
          expect(state.reason).toBe(interruptedReason);
          expect(
            retainedNativeReservationContinuation(
              f.store,
              next,
              queue.get(decided.id).proposal,
              journal,
              reservation,
            ),
          ).toBeNull();
        } finally {
          journal.close();
        }
        await tick(context);
        await tick(context);
        expect(dispatch).not.toHaveBeenCalled();
        expect(queue.get(decided.id).proposal.status).toBe(decided.status);
        expect(
          queue
            .list()
            .filter(
              (entry) =>
                ["approved", "dispatching", "dispatched"].includes(
                  entry.proposal.status,
                ) && entry.proposal.configurationRevision === next.revision,
            ),
        ).toEqual([]);
        expect(snapshot()).toEqual(before);
      }
    } finally {
      f.store.close();
    }
  },
);
it("recovers a host interruption after committing without committing or replaying again", async () => {
  const f = await fixture();
  try {
    const readFile = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
      if (
        String(args[0]) === path.join(f.worktree, "src", "code.ts") &&
        f.gitAt(f.worktree, "rev-parse", "HEAD") !== f.evidence.baseRevision
      )
        throw new Error("fixture host exit after Git commit");
      return readFile(...args);
    });
    await expect(
      retainInterruptedWorkspaceImplementation(f.database, f.evidence),
    ).rejects.toThrow("fixture host exit");
    spy.mockRestore();
    const revision = f.gitAt(f.worktree, "rev-parse", "HEAD");
    expect(revision).not.toBe(f.evidence.baseRevision);
    expect(
      (await retainInterruptedWorkspaceImplementation(f.database, f.evidence))
        .revision,
    ).toBe(revision);
    const journal = track(new MultiProjectJournal(f.database));
    expect(journal.events(f.catalog.id)).toEqual(f.before);
    journal.close();
  } finally {
    f.store.close();
  }
});
it.each([
  "no-revision",
  "wrong-base",
  "wider-scope",
  "other-model",
  "other-account",
  "unretained",
] as const)(
  "preserves the prior hold for %s continuations",
  async (failure) => {
    const f = await fixture();
    try {
      const retained = await retainInterruptedWorkspaceImplementation(
        f.database,
        f.evidence,
      );
      const next = updateWorkspaceConfiguration(
        f.store,
        f.config.revision,
        (c) => ({
          ...c,
          taskTemplates: c.taskTemplates.map((task) => ({
            ...task,
            baseBranch: retained.revision,
          })),
        }),
      );
      const queue = createOrchestrationProposalQueue({
        store: f.store,
        namespace: next.id,
      });
      const observed = queue.ingest(intakeTestItem("new"), next.revision);
      if (failure === "no-revision") next.revision = f.config.revision;
      if (failure === "wrong-base")
        next.taskTemplates[0]!.baseBranch = f.evidence.baseRevision;
      if (failure === "wider-scope")
        next.taskTemplates[0]!.scopes.push("src/other.ts");
      if (failure === "other-model")
        next.runtime.phaseDefinitions[0]!.model.id = "different-model";
      if (failure === "other-account")
        next.discovery[0]!.authentication = {
          kind: "github-cli",
          account: "different",
          allowedAccounts: ["different"],
        };
      if (failure === "unretained") {
        const current = f.store.read(retained.key);
        f.store.compareAndSwap(
          retained.key,
          current.version,
          { state: "prepared" },
          { kind: "fixture", at: new Date().toISOString() },
        );
      }
      expect(
        priorProposalExecutionHold(
          observed,
          queue.list().map((entry) => entry.proposal),
          { configuration: next, store: f.store },
        ),
      ).toBeTruthy();
    } finally {
      f.store.close();
    }
  },
);
it.each([
  "changed-file",
  "unaccounted-file",
  "active-owner",
  "changed-launch",
] as const)("fails closed before committing %s", async (failure) => {
  const f = await fixture();
  try {
    if (failure === "changed-file")
      fs.writeFileSync(path.join(f.worktree, "src", "code.ts"), "different\n");
    if (failure === "unaccounted-file")
      fs.writeFileSync(path.join(f.worktree, "outside.txt"), "not approved");
    if (failure === "active-owner") f.put(f.ownerKey, { state: "active" });
    if (failure === "changed-launch") f.evidence.launchDigest = "0".repeat(64);
    await expect(
      retainInterruptedWorkspaceImplementation(f.database, f.evidence),
    ).rejects.toThrow();
    expect(f.gitAt(f.worktree, "rev-parse", "HEAD")).toBe(
      f.evidence.baseRevision,
    );
  } finally {
    f.store.close();
  }
});
it.each([
  "receipt",
  "other-tool",
  "other-model",
  "other-prompt",
  "other-limit",
  "active-process",
  "partial-accounting",
  "mixed-session",
  "missing-shutdown",
  "missing-process-close",
] as const)(
  "rejects ambiguous %s evidence, not just missing receipts",
  async (failure) => {
    const f = await fixture();
    try {
      const events = structuredClone(f.events);
      if (failure === "receipt")
        events[2]!.data = {
          content: "<orchestration-receipt>{}</orchestration-receipt>",
        };
      if (failure === "other-tool")
        events[3]!.data = { toolName: "powershell" };
      if (failure === "other-model")
        events[2]!.data = {
          content: "",
          model: "different-model",
          providerId: "copilot",
          apiCallId: "fixture",
        };
      if (failure === "other-prompt")
        events[1]!.data = { content: "different request" };
      if (failure === "other-limit")
        events[4]!.data = {
          warningType: "session_limits",
          message: "Some other session limit",
        };
      if (failure === "active-process")
        vi.mocked(process.kill).mockReturnValue(true);
      if (failure === "partial-accounting")
        events.at(-1)!.data = {
          accountingSnapshot: { aiCreditsStatus: "partial", totalNanoAiu: 1 },
        };
      if (failure === "mixed-session") events.splice(1, 0, events[0]!);
      if (failure === "missing-shutdown") events.pop();
      expect(() =>
        verifyInterruptedCreditStop(
          events.map((e) => JSON.stringify(e)).join("\n"),
          failure === "missing-process-close" ? "" : f.processLog,
          {
            sessionId: f.evidence.sessionId,
            processLogFilename: f.evidence.processLogFilename,
            request: f.request,
            model: "fixture-model",
            controls: f.config.runtime.executionControls,
            admittedAt: Date.parse("2026-01-01T00:00:01.000Z"),
            terminalAt: Date.parse("2026-01-01T00:00:10.000Z"),
          },
        ),
      ).toThrow();
    } finally {
      f.store.close();
    }
  },
);
