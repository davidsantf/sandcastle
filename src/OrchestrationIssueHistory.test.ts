import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  digest,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import {
  createIssueLimits,
  nativeIssueIdentity,
} from "./OrchestrationIssueLimits.js";
import { reconcileIssueAccounting } from "./OrchestrationIssueHistory.js";
import { createOrchestrationProposalTask } from "./OrchestrationNativeHost.js";
import { orchestrationServiceDigest } from "./OrchestrationOperations.js";
import { createOrchestrationProposalQueue } from "./OrchestrationProposal.js";
import { intakeTestItem } from "./OrchestrationProposal.test.js";
import {
  OrchestrationWorkspaceStore,
  initializeWorkspace,
  updateWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import { buildLogFilename } from "./run.js";

const stores: OrchestrationWorkspaceStore[] = [];
const folders: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const folder of folders.splice(0))
    fs.rmSync(folder, { recursive: true, force: true });
});
const event = (seconds: number) => ({
  kind: "fixture",
  at: `2026-01-01T00:00:${seconds.toString().padStart(2, "0")}.000Z`,
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "issue-history-"));
  folders.push(root);
  vi.spyOn(os, "homedir").mockReturnValue(root);
  const store = new OrchestrationWorkspaceStore(":memory:");
  stores.push(store);
  initializeWorkspace(store, "fixture");
  const configuration = updateWorkspaceConfiguration(store, 1, (current) => ({
    ...current,
    projects: [
      {
        id: "api",
        repositoryRoot: root,
        mode: "individual",
        hub: { kind: "github", repository: "org/api" },
      },
    ],
    runtime: {
      ...current.runtime,
      issueLimits: {
        account: "approved-account",
        maxCycles: 10,
        acceptResponseOvershoot: false,
        monthlyAllowance: {
          credits: 1_000_000,
          evidence: "Approved account UI allowance",
          verifiedAt: "2026-01-01T00:00:00Z",
        },
      },
    },
    taskTemplates: [
      {
        id: "code",
        projectId: "api",
        title: "Scoped correction",
        branch: "orchestration/code",
        baseBranch: "main",
        brief: "Fix scoped code",
        scopes: ["code.ts"],
        labels: [],
        dependsOn: [],
        requiresContracts: [],
        providesContracts: [],
        acceptance: [{ label: "regression", command: "trusted" }],
      },
    ],
  }));
  const queue = createOrchestrationProposalQueue({
    store,
    namespace: configuration.id,
  });
  const item = intakeTestItem();
  queue.ingest(item, configuration.revision);
  const task = createOrchestrationProposalTask(
    configuration.taskTemplates[0]!,
    item,
    configuration.revision,
  );
  const key = `local-execution/${digest("launch")}`;
  const launch = {
    projectId: "api",
    taskId: task.id,
    branch: task.branch,
    stage: "implement",
    configurationRevision: configuration.revision,
    requestedModel: { id: "fixture-model" },
  };
  store.compareAndSwap(key, 0, { ...launch, outcome: "reserved" }, event(8));
  store.compareAndSwap(key, 1, { ...launch, outcome: "admitted" }, event(9));
  store.compareAndSwap(key, 2, { ...launch, outcome: "unknown" }, event(20));
  const ownerKey = `service-owner/${orchestrationServiceDigest(configuration.id)}`;
  store.compareAndSwap(ownerKey, 0, { state: "released" }, event(21));
  const sessionId = randomUUID();
  const worktree = path.join(root, ".sandcastle", "worktrees", "code");
  const events = [
    {
      type: "session.start",
      timestamp: event(10).at,
      data: {
        sessionId,
        selectedModel: "fixture-model",
        context: { cwd: worktree, gitRoot: worktree, branch: task.branch },
      },
    },
    {
      type: "session.shutdown",
      timestamp: event(19).at,
      data: {
        accountingSnapshot: {
          aiCreditsStatus: "complete",
          totalNanoAiu: 30_206_480_000,
        },
      },
    },
  ];
  const filename = path.join(
    root,
    ".copilot",
    "session-state",
    sessionId,
    "events.jsonl",
  );
  const writeSession = () => {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const text = events.map((entry) => JSON.stringify(entry)).join("\n");
    fs.writeFileSync(filename, text);
    return createHash("sha256").update(text).digest("hex");
  };
  const evidence = {
    projectId: "api",
    itemId: item.id,
    configurationRevision: configuration.revision,
    launches: [
      {
        key,
        version: 3,
        digest: digest(store.read(key).value),
        sessionId,
        sessionDigest: writeSession(),
      },
    ],
  };
  return {
    store,
    root,
    configuration,
    launch,
    key,
    ownerKey,
    evidence,
    events,
    writeSession,
    filename,
  };
}

it("audits exact historical spending without replaying or rewriting the original unknown execution", () => {
  const { store, key, evidence } = fixture();
  const original = store.read(key);
  const record = reconcileIssueAccounting(store, evidence);
  expect(record.historicalNanoAiu).toBe(30_206_480_000);
  expect(record.limitNanoAiu).toBe(100_000_000_000_000);
  expect(record.historicalCycles).toBe(1);
  expect(record.historicalUsageKnown).toBe(true);
  expect(record.invocations).toEqual([]);
  expect(record.historicalLast?.stage).toBe("implement");
  expect(reconcileIssueAccounting(store, evidence)).toEqual(record);
  expect(store.read(key)).toEqual(original);
});

it("does not charge a second cycle for review continuing an already charged historical implementation", () => {
  const { store, configuration, launch, evidence } = fixture();
  reconcileIssueAccounting(store, evidence);
  const limits = createIssueLimits({
    store,
    namespace: configuration.id,
    issue: nativeIssueIdentity(configuration.projects[0]!.hub, evidence.itemId),
    policy: {
      ...configuration.runtime.issueLimits!,
      acceptResponseOvershoot: true,
    },
    historicalWork: true,
  });
  const request: OrchestrationWorkerRequest = {
    invocation: randomUUID(),
    intent: digest("review"),
    stage: "review",
    project: configuration.projects[0]!,
    task: {
      ...configuration.taskTemplates[0]!,
      id: launch.taskId,
      branch: launch.branch,
    },
    artifacts: {},
    contracts: {},
    failures: [],
  };
  expect(limits.reserve(request)).toBe(99_969);
  expect(limits.status()!.cycles).toHaveLength(0);
  expect(limits.status()!.invocations[0]!.cycle).toBe(1);
});

it("fails closed for missing, duplicated, stale and incomplete historical session evidence", () => {
  const { store, evidence, events, writeSession } = fixture();
  expect(() =>
    reconcileIssueAccounting(store, { ...evidence, launches: [] }),
  ).toThrow("every issue launch");
  expect(() =>
    reconcileIssueAccounting(store, {
      ...evidence,
      launches: [...evidence.launches, ...evidence.launches],
    }),
  ).toThrow("every issue launch");
  expect(() =>
    reconcileIssueAccounting(store, {
      ...evidence,
      launches: [{ ...evidence.launches[0], version: 2 }],
    }),
  ).toThrow("changed");
  events[1]!.data.accountingSnapshot!.aiCreditsStatus = "pending";
  evidence.launches[0]!.sessionDigest = writeSession();
  expect(() => reconcileIssueAccounting(store, evidence)).toThrow();
});

it("rejects a complete session outside the exact admitted launch interval", () => {
  const { store, evidence, events, writeSession } = fixture();
  events[0]!.timestamp = event(1).at;
  evidence.launches[0]!.sessionDigest = writeSession();
  expect(() => reconcileIssueAccounting(store, evidence)).toThrow(
    "admitted launch interval",
  );
});

it("requires exclusive maintenance and original unambiguous issue bindings", () => {
  const { store, evidence, ownerKey } = fixture();
  store.compareAndSwap(ownerKey, 1, { state: "active" }, event(22));
  expect(() => reconcileIssueAccounting(store, evidence)).toThrow(
    "Stop and settle",
  );
  store.compareAndSwap(ownerKey, 2, { state: "released" }, event(23));
  expect(() =>
    reconcileIssueAccounting(store, { ...evidence, itemId: "999" }),
  ).toThrow("every issue launch");
});

it("counts no-model work as zero only from the exact retained prelaunch settlement and unchanged log", () => {
  const { store, root, launch, key, evidence } = fixture();
  const settledLaunch = { ...launch, stage: "plan", outcome: "unknown" };
  store.compareAndSwap(key, 3, settledLaunch, event(21));
  const log = path.join(
    root,
    ".sandcastle",
    "logs",
    buildLogFilename(
      launch.branch,
      undefined,
      `orchestration-api-${launch.taskId}-plan`,
    ),
  );
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, "Retained verified prelaunch error");
  store.compareAndSwap(
    `planning-settlement/${digest("proof")}`,
    0,
    {
      launchKey: key,
      launchVersion: 4,
      launchDigest: digest(settledLaunch),
      logDigest: digest(fs.readFileSync(log, "utf8")),
      kind: "verified-prelaunch-plan-command-too-long",
    },
    event(22),
  );
  const zeroEvidence = {
    ...evidence,
    launches: [{ key, version: 4, digest: digest(settledLaunch) }],
  };
  fs.appendFileSync(log, "\nUnexpected later work");
  expect(() => reconcileIssueAccounting(store, zeroEvidence)).toThrow(
    "log changed",
  );
  fs.writeFileSync(log, "Retained verified prelaunch error");
  const result = reconcileIssueAccounting(store, zeroEvidence);
  expect(result.historicalNanoAiu).toBe(0);
  expect(result.historicalCycles).toBe(0);
});
