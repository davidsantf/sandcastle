import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { get as httpGet } from "node:http";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  dashboardHealth,
  readDashboardWorkspace,
  startOrchestrationDashboard,
  dashboardConfigurationSchema,
} from "./OrchestrationDashboard.js";
import {
  OrchestrationWorkspaceStore,
  initializeWorkspace,
  updateWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import { createOrchestrationProposalQueue } from "./OrchestrationProposal.js";
import { orchestrationServiceDigest } from "./OrchestrationOperations.js";
import { nativePollKey } from "./OrchestrationNativeHost.js";
import {
  createGithubWorkflow,
  githubWorkflowKey,
} from "./OrchestrationGithubWorkflow.js";
import {
  issueLimitsKey,
  nativeIssueIdentity,
  type IssueLimitsPolicy,
} from "./OrchestrationIssueLimits.js";
import { digest } from "./MultiProjectProtocol.js";

const folders: string[] = [];
afterEach(() =>
  folders
    .splice(0)
    .forEach((f) => fs.rmSync(f, { recursive: true, force: true })),
);
function fixture(issueLimits?: IssueLimitsPolicy) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dashboard-"));
  folders.push(directory);
  const database = path.join(directory, "workspace.sqlite");
  const store = new OrchestrationWorkspaceStore(database);
  initializeWorkspace(store, "fixture");
  const source = {
    id: "github",
    projectId: "api",
    hub: { kind: "github" as const, repository: "fixture/api" },
    selector: {
      assignedToOrLabel: {
        assignedTo: "fixture-user",
        optedInLabel: "orchestration-ready",
      },
    },
    pageSize: 10,
    maxPages: 5,
    includeReviewFeedback: true,
    includeDependencies: true,
  };
  const config = updateWorkspaceConfiguration(store, 1, (c) => ({
    ...c,
    runtime: { ...c.runtime, ...(issueLimits ? { issueLimits } : {}) },
    projects: [
      {
        id: "api",
        mode: "individual",
        repositoryRoot: directory,
        hub: source.hub,
      },
    ],
    discovery: [source],
  }));
  const put = (key: string, value: unknown, at = "2026-11-11T21:00:00.000Z") =>
    store.compareAndSwap(key, store.read(key).version, value, {
      kind: "fixture-event",
      at,
    });
  return { database, store, config, source, put };
}
it("shows cumulative issue limits without inventing spending, a remaining balance or cycle counts before accounting", async () => {
  const policy: IssueLimitsPolicy = {
    account: "approved-account",
    monthlyAllowance: {
      credits: 1_000_000,
      evidence: "Approved account allowance",
      verifiedAt: "2026-01-01T00:00:00Z",
    },
    acceptResponseOvershoot: false,
    maxCycles: 10,
  };
  const f = fixture(policy);
  try {
    createOrchestrationProposalQueue({
      store: f.store,
      namespace: f.config.id,
    }).ingest(
      {
        sourceId: "github",
        projectId: "api",
        id: "306",
        kind: "issue",
        title: "Scoped correction",
        body: "not public",
        updatedAt: "2026-11-11T20:00:00Z",
        url: "https://github.com/fixture/api/issues/306",
        revision: "a".repeat(64),
        feedback: [],
        dependencies: [],
      },
      f.config.revision,
    );
    const read = async () =>
      (
        await readDashboardWorkspace({
          name: "Fixture",
          database: f.database,
        })
      ).proposals[0]!.issueLimits;
    expect(await read()).toMatchObject({
      overshootAccepted: false,
      remainingCredits: undefined,
      knownSpentCredits: undefined,
      cyclesUsed: undefined,
      diagnostic: expect.stringContaining("not initialized"),
    });
    const issue = nativeIssueIdentity(f.source.hub, "306");
    const ledger = {
      schemaVersion: 1,
      issue,
      account: policy.account,
      allowanceDigest: digest(policy.monthlyAllowance),
      limitNanoAiu: 100_000 * 1e9,
      historicalUsageKnown: false,
      historicalNanoAiu: 0,
      historicalCycles: 0,
      cycles: [],
      invocations: [],
    };
    f.put(issueLimitsKey(f.config.id, issue), ledger);
    expect(await read()).toMatchObject({
      limitCredits: 100_000,
      knownSpentCredits: 0,
      remainingCredits: undefined,
      cyclesUsed: undefined,
      diagnostic: expect.stringContaining("Historical"),
    });
    f.put(issueLimitsKey(f.config.id, issue), {
      ...ledger,
      historicalUsageKnown: true,
      historicalNanoAiu: 130_168_916_000,
      historicalCycles: 6,
    });
    expect(await read()).toMatchObject({
      overshootAccepted: false,
      knownSpentCredits: 130.168916,
      remainingCredits: 99_869.831084,
      cyclesUsed: 6,
      maxCycles: 10,
    });
    updateWorkspaceConfiguration(f.store, f.config.revision, (config) => ({
      ...config,
      runtime: {
        ...config.runtime,
        issueLimits: {
          ...policy,
          monthlyAllowance: {
            ...policy.monthlyAllowance!,
            credits: 2_000_000,
          },
        },
      },
    }));
    expect(await read()).toMatchObject({
      remainingCredits: undefined,
      knownSpentCredits: 130.168916,
      cyclesUsed: 6,
      diagnostic: expect.stringContaining("does not match"),
    });
    updateWorkspaceConfiguration(f.store, f.config.revision + 1, (config) => ({
      ...config,
      runtime: {
        ...config.runtime,
        issueLimits: {
          account: policy.account,
          creditEnforcement: "none",
          acceptResponseOvershoot: false,
          maxCycles: 10,
        },
      },
    }));
    expect(await read()).toMatchObject({
      creditEnforcement: "none",
      enforceability: "no credit ceiling",
      limitCredits: undefined,
      remainingCredits: undefined,
      knownSpentCredits: 130.168916,
      cyclesUsed: 6,
      diagnostic: "",
    });
  } finally {
    f.store.close();
  }
});
it("shows an earlier unknown hold across source revisions without changing observed state, then exposes actual review findings", async () => {
  const f = fixture();
  const queue = createOrchestrationProposalQueue({
    store: f.store,
    namespace: f.config.id,
  });
  const item = {
    sourceId: "github",
    projectId: "api",
    id: "306",
    kind: "issue" as const,
    title: "Scoped correction",
    body: "untrusted",
    updatedAt: "2026-11-11T20:00:00Z",
    url: "https://github.com/fixture/api/issues/306",
    revision: "a".repeat(64),
    feedback: [],
    dependencies: [],
  };
  const original = queue.ingest(item, f.config.revision);
  await queue.plan(
    original.id,
    async () => {
      throw new Error("uncertain");
    },
    new AbortController().signal,
  );
  f.put(githubWorkflowKey(f.config.id, "github", "306"), {
    proposalId: original.id,
    configurationRevision: f.config.revision,
    sourceRevision: original.sourceRevision,
    stage: "orchestration-planning",
    sync: "confirmed",
  });
  const unknown = await readDashboardWorkspace({
    name: "Fixture",
    database: f.database,
  });
  expect(
    unknown.proposals.find((proposal) => proposal.id === original.id),
  ).toMatchObject({
    state: "unknown",
    effectiveState: "blocked",
  });
  const current = queue.ingest(
    { ...item, revision: "b".repeat(64) },
    f.config.revision,
  );
  f.put(githubWorkflowKey(f.config.id, "github", "306"), {
    proposalId: current.id,
    configurationRevision: f.config.revision,
    sourceRevision: current.sourceRevision,
    stage: "orchestration-reviewing",
    sync: "confirmed",
    review: {
      attempt: 10,
      revision: "c".repeat(40),
      findings: ["Handle empty input"],
    },
  });
  f.store.close();
  const result = await readDashboardWorkspace({
    name: "Fixture",
    database: f.database,
  });
  expect(
    result.proposals.find((proposal) => proposal.id === current.id),
  ).toMatchObject({
    state: "observed",
    effectiveState: "blocked",
    unresolvedPrior: true,
    stageOwner: "agent",
    review: { iteration: 10, limit: 10, findings: ["Handle empty input"] },
  });
});
it("shows verified catalog settlement ahead of retained hub status without unblocking or hiding synchronization evidence", async () => {
  const f = fixture();
  try {
    const queue = createOrchestrationProposalQueue({
      store: f.store,
      namespace: f.config.id,
    });
    const proposal = queue.ingest(
      {
        sourceId: "github",
        projectId: "api",
        id: "306",
        kind: "issue",
        title: "Scoped investigation",
        body: "not public",
        updatedAt: "2026-11-11T20:00:00Z",
        url: "https://github.com/fixture/api/issues/306",
        revision: "a".repeat(64),
        feedback: [],
        dependencies: [],
      },
      f.config.revision,
    );
    await queue.plan(
      proposal.id,
      async () => {
        throw new Error("uncertain");
      },
      new AbortController().signal,
    );
    queue.settlePlanningOutcome(
      proposal.id,
      "b".repeat(64),
      "pre-model-catalog-authentication",
    );
    f.put(githubWorkflowKey(f.config.id, "github", "306"), {
      proposalId: proposal.id,
      configurationRevision: f.config.revision,
      sourceRevision: proposal.sourceRevision,
      stage: "orchestration-planning",
      sync: "blocked",
      diagnostic: "Earlier uncertain outcome",
    });
    const result = await readDashboardWorkspace({
      name: "Fixture",
      database: f.database,
    });
    expect(result.proposals[0]).toMatchObject({
      state: "unknown",
      effectiveState: "blocked",
      workflowSync: "blocked",
      diagnostic: expect.stringMatching(
        /^Planning terminated before model execution.*Microsoft 365 catalog authentication.*Hub status: Earlier uncertain outcome$/,
      ),
    });
  } finally {
    f.store.close();
  }
});
it("maps real proposal and launch shapes; keeps unknown outcomes and local-proof boundaries without bodies or paths", async () => {
  const f = fixture();
  const queue = createOrchestrationProposalQueue({
    store: f.store,
    namespace: f.config.id,
  });
  queue.ingest(
    {
      sourceId: "github",
      projectId: "api",
      id: "306",
      url: "https://github.com/fixture/api/issues/306",
      kind: "issue",
      title: "<img src=x onerror=alert(1)>",
      body: "secret-body-not-for-dashboard",
      updatedAt: "2026-11-11T20:00:00Z",
      revision: "a".repeat(64),
      feedback: [],
      dependencies: [],
    },
    f.config.revision,
  );
  const suffix = orchestrationServiceDigest(f.config.id);
  f.put(`service-owner/${suffix}`, { state: "active", pid: 12345 });
  f.put(nativePollKey(f.config, f.source), {
    failures: 0,
    diagnostic: "",
    cursor: { page: 1 },
  });
  f.put("local-execution/fixture", {
    stage: "specify",
    outcome: "unknown",
    diagnostic:
      "Copilot session credit limit exhausted (30.20648 AI credits used); token=abc C:\\private\\path",
    requestedAgent: "devsquad:devsquad.specify",
    taskId: "fixture-task",
    configurationRevision: f.config.revision,
    pluginDirectory: "C:\\private",
    secret: "never-expose",
  });
  f.put("native-local-validation/fixture", {
    state: "failed",
    evaluatedScope: 4,
    diagnostic: "token=abc C:\\private\\path",
  });
  const before = f.store.events();
  f.store.close();
  const result = await readDashboardWorkspace(
    { name: "Fixture", database: f.database },
    {
      now: Date.parse("2026-11-11T21:00:20Z"),
      control: async () => ({
        state: "idle",
        ownerId: "fixture-owner",
        passes: 1,
        diagnostic: "",
        focus: f.config.focus,
        operations: { reserved: 0, completed: 0 },
        evidence: [],
        lastFailure: null,
        failureEvidence: "none",
      }),
    },
  );
  expect(result.health).toBe("online");
  expect(result.proposals[0]).toMatchObject({
    issue: "306",
    title: "<img src=x onerror=alert(1)>",
    currentConfiguration: true,
  });
  expect(result.phases[0]).toMatchObject({
    stage: "specify",
    outcome: "unknown",
    diagnostic:
      "Copilot session credit limit exhausted (30.20648 AI credits used); [redacted] [local path]",
  });
  expect(result.validations[0]).toMatchObject({
    state: "failed",
    evaluatedScope: 4,
    independentReview: false,
  });
  expect(JSON.stringify(result)).not.toMatch(
    /secret-body|never-expose|C:\\\\private|token=abc/,
  );
  const unreachable = await readDashboardWorkspace(
    { name: "Fixture", database: f.database },
    {
      control: async () => {
        throw new Error("token=must-not-leak");
      },
    },
  );
  expect(unreachable.health).toBe("offline");
  expect(unreachable.blockers[0]).toContain("control is unreachable");
  expect(JSON.stringify(unreachable)).not.toContain("must-not-leak");
  const readOnly = new OrchestrationWorkspaceStore(f.database, Date.now, {
    readOnly: true,
  });
  expect(readOnly.events()).toEqual(before);
  expect(readOnly.recentEvents(2)).toHaveLength(2);
  expect(readOnly.recentEvents(2)[1]?.sequence).toBe(before.at(-1)?.sequence);
  expect(() =>
    readOnly.compareAndSwap(
      "write",
      0,
      {},
      { kind: "forbidden", at: new Date().toISOString() },
    ),
  ).toThrow("read-only");
  readOnly.close();
});
it("distinguishes stale polling from stopped services and exposes retained failure without claiming active work", async () => {
  const f = fixture();
  f.put(`service-failure/${orchestrationServiceDigest(f.config.id)}`, {
    classification: "host-callback-failed",
    phase: "tick",
    at: "2026-11-11T21:00:00Z",
  });
  f.store.close();
  const result = await readDashboardWorkspace({
    name: "Stopped",
    database: f.database,
  });
  expect(result.health).toBe("offline");
  expect(result.blockers[0]).toContain("host-callback-failed");
  expect(result.activePhases).toBe(0);
  expect(
    dashboardHealth(
      "idle",
      "2026-11-11T20:00:00Z",
      60000,
      Date.parse("2026-11-11T21:00:00Z"),
    ),
  ).toBe("stale");
  expect(dashboardHealth("idle", undefined, 60000, Date.now())).toBe("stale");
});
it("serves only same-origin GET routes, rejects control/path requests, isolates unavailable projects and bounds collection", async () => {
  let calls = 0;
  const service = await startOrchestrationDashboard({
    workspaces: [
      { name: "Unavailable", database: path.resolve("not-a-database") },
    ],
    port: 0,
    read: async () => {
      calls++;
      throw new Error("token=private C:\\private");
    },
  });
  try {
    const get = await fetch(service.url + "/api/state");
    const body = await get.text();
    expect(body).toContain("Canonical journal unavailable");
    expect(body).not.toContain("token=private");
    expect(get.headers.get("access-control-allow-origin")).toBeNull();
    expect(
      (await fetch(service.url + "/api/state", { method: "POST" })).status,
    ).toBe(405);
    expect(
      (
        await fetch(service.url + "/api/state", {
          headers: { Origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    const navigation = await new Promise<number | undefined>(
      (resolve, reject) => {
        httpGet(
          service.url + "/",
          {
            headers: {
              "Sec-Fetch-Site": "cross-site",
              "Sec-Fetch-Mode": "navigate",
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        ).on("error", reject);
      },
    );
    expect(navigation).toBe(200);
    const invalidHost = await new Promise<number | undefined>(
      (resolve, reject) => {
        httpGet(
          service.url + "/api/state",
          { headers: { Host: "evil.example" } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        ).on("error", reject);
      },
    );
    expect(invalidHost).toBe(403);
    expect(
      (
        await fetch(service.url + "/api/state", {
          headers: { "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
    ).toBe(403);
    expect((await fetch(service.url + "/execute")).status).toBe(404);
    expect(
      (await fetch(service.url + "/api/state?database=C:\\private")).status,
    ).toBe(404);
    await Promise.all([
      fetch(service.url + "/api/state"),
      fetch(service.url + "/api/state"),
    ]);
    expect(calls).toBe(1);
    expect(service.server.address()).toMatchObject({ address: "127.0.0.1" });
  } finally {
    await service.close();
  }
});
it("rejects duplicated canonical input paths", () => {
  const database = path.resolve("fixture.sqlite");
  expect(() =>
    dashboardConfigurationSchema.parse({
      workspaces: [
        { name: "A", database },
        { name: "B", database },
      ],
    }),
  ).toThrow("duplicate database");
});
it("does not create directories or a ledger when a configured journal is missing", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "dashboard-missing-"),
  );
  folders.push(directory);
  const parent = path.join(directory, "absent");
  await expect(
    readDashboardWorkspace({
      name: "Missing",
      database: path.join(parent, "missing.sqlite"),
    }),
  ).rejects.toThrow();
  expect(fs.existsSync(parent)).toBe(false);
});

it("V1a isolates same-number issues by registered project/source and retains unknown accounting without effects", async () => {
  const f = fixture({
    account: "approved-account",
    creditEnforcement: "none",
    acceptResponseOvershoot: false,
    maxCycles: 10,
  });
  try {
    const config = updateWorkspaceConfiguration(
      f.store,
      f.config.revision,
      (c) => ({
        ...c,
        projects: [
          ...c.projects,
          {
            ...c.projects[0]!,
            id: "web",
            repositoryRoot: path.join(path.dirname(f.database), "web"),
            hub: { kind: "github", repository: "fixture/web" },
          },
        ],
        discovery: [
          ...c.discovery,
          {
            ...f.source,
            id: "web-source",
            projectId: "web",
            hub: { kind: "github", repository: "fixture/web" },
          },
        ],
      }),
    );
    const queue = createOrchestrationProposalQueue({
      store: f.store,
      namespace: config.id,
    });
    for (const [sourceId, projectId] of [
      ["github", "api"],
      ["web-source", "web"],
    ] as const) {
      queue.ingest(
        {
          sourceId,
          projectId,
          id: "306",
          kind: "issue",
          title: `Issue ${projectId}`,
          body: "private-body",
          updatedAt: "2026-11-11T20:00:00Z",
          url: `https://github.com/fixture/${projectId}/issues/306`,
          revision: "a".repeat(64),
          feedback: [],
          dependencies: [],
        },
        config.revision,
      );
    }
    const api = queue
      .list()
      .find(({ proposal }) => proposal.source.projectId === "api")!.proposal;
    f.put(githubWorkflowKey(config.id, "github", "306"), {
      proposalId: api.id,
      configurationRevision: config.revision,
      sourceRevision: api.sourceRevision,
      stage: "orchestration-reviewing",
      sync: "blocked",
      diagnostic: "token=abc C:\\private\\path needs reconciliation",
    });
    const issue = nativeIssueIdentity(f.source.hub, "306");
    f.put(issueLimitsKey(config.id, issue), {
      schemaVersion: 1,
      issue,
      account: "approved-account",
      creditEnforcement: "none",
      historicalUsageKnown: false,
      historicalNanoAiu: 0,
      historicalCycles: 0,
      cycles: [],
      invocations: [],
    });
    const before = f.store.events();
    const result = await readDashboardWorkspace({
      name: "Same name",
      database: f.database,
    });
    expect(result.proposals).toHaveLength(2);
    expect(result.proposals[0]).toMatchObject({
      summary: {
        identity: {
          workspace: config.id,
          project: "api",
          source: "github",
          issue: "306",
          configuration: config.revision,
        },
        stage: "orchestration-reviewing",
        blocker: "[redacted] [local path] needs reconciliation",
        cycles: undefined,
        knownSpentCredits: 0,
        usage: "unknown",
        sourceUpdatedAt: "2026-11-11T20:00:00Z",
        sourceRevision: "a".repeat(64),
        freshness: "retained; provider freshness not checked",
      },
    });
    expect(result.proposals[1]).toMatchObject({
      summary: {
        identity: { project: "web", source: "web-source" },
        stage: "unknown",
        cycles: undefined,
        knownSpentCredits: undefined,
        usage: "missing",
        blocker: "No revision-bound workflow evidence recorded",
      },
    });
    const summaries = result.proposals.map((p) => p.summary);
    expect(new Set(summaries.map((s) => s.key)).size).toBe(2);
    const renamed = await readDashboardWorkspace({
      name: "Renamed",
      database: f.database,
    });
    expect(renamed.proposals.map((p) => p.summary.key)).toEqual(
      summaries.map((s) => s.key),
    );
    expect(JSON.stringify(result)).not.toMatch(
      /private-body|token=abc|C:\\\\private/,
    );
    expect(f.store.events()).toEqual(before);
  } finally {
    f.store.close();
  }
});

it("V1a refuses a journal changed during collection rather than combining old configuration with new evidence", async () => {
  const f = fixture();
  try {
    f.put(`service-owner/${orchestrationServiceDigest(f.config.id)}`, {
      state: "active",
      pid: 12345,
    });
    const before = f.store.events().length;
    await expect(
      readDashboardWorkspace(
        { name: "Fixture", database: f.database },
        {
          control: async () => {
            updateWorkspaceConfiguration(f.store, f.config.revision, (c) => ({
              ...c,
              pollIntervalMs: c.pollIntervalMs + 1,
            }));
            return {
              state: "idle",
              ownerId: "fixture",
              passes: 1,
              diagnostic: "",
              focus: f.config.focus,
              operations: { reserved: 0, completed: 0 },
              evidence: [],
              lastFailure: null,
              failureEvidence: "none",
            };
          },
        },
      ),
    ).rejects.toThrow(
      "Journal changed during collection; mixed evidence refused. Refresh to retry.",
    );
    expect(f.store.events()).toHaveLength(before + 1);
    const service = await startOrchestrationDashboard({
      workspaces: [{ name: "Fixture", database: f.database }],
      port: 0,
      read: (workspace) =>
        readDashboardWorkspace(workspace, {
          control: async () => {
            f.put("fixture:changed-review", { revision: "new", findings: [] });
            return {
              state: "idle",
              ownerId: "fixture",
              passes: 1,
              diagnostic: "",
              focus: f.config.focus,
              operations: { reserved: 0, completed: 0 },
              evidence: [],
              lastFailure: null,
              failureEvidence: "none",
            };
          },
        }),
    });
    try {
      const payload = z
        .object({
          projects: z.array(z.record(z.string(), z.unknown())),
        })
        .parse(await (await fetch(service.url + "/api/state")).json());
      expect(payload.projects[0]).toEqual({
        name: "Fixture",
        health: "error",
        error:
          "Journal changed during collection; mixed evidence refused. Refresh to retry.",
      });
    } finally {
      await service.close();
    }
  } finally {
    f.store.close();
  }
});

it("V1a withholds a stale or cross-revision workflow and rejects unregistered issue scope", async () => {
  const f = fixture();
  try {
    const queue = createOrchestrationProposalQueue({
      store: f.store,
      namespace: f.config.id,
    });
    const item = {
      sourceId: "github",
      projectId: "api",
      id: "306",
      kind: "issue" as const,
      title: "Scoped correction",
      body: "private",
      updatedAt: "2026-11-11T20:00:00Z",
      url: "https://github.com/fixture/api/issues/306",
      revision: "a".repeat(64),
      feedback: [],
      dependencies: [],
    };
    const proposal = queue.ingest(item, f.config.revision);
    const workflowKey = githubWorkflowKey(f.config.id, "github", "306");
    for (const mismatch of [
      {
        sourceRevision: "b".repeat(64),
        configurationRevision: f.config.revision,
      },
      { sourceRevision: proposal.sourceRevision, configurationRevision: 999 },
    ]) {
      f.put(workflowKey, {
        proposalId: proposal.id,
        stage: "orchestration-done",
        sync: "confirmed",
        ...mismatch,
        review: { findings: [], revision: "c".repeat(40) },
      });
      const read = await readDashboardWorkspace({
        name: "Fixture",
        database: f.database,
      });
      expect(read.proposals[0]).toMatchObject({
        effectiveState: "observed",
        review: undefined,
        summary: {
          stage: "unknown",
          blocker: "Workflow identity/revision does not match this observation",
        },
      });
    }
    updateWorkspaceConfiguration(f.store, f.config.revision, (c) => ({
      ...c,
      pollIntervalMs: c.pollIntervalMs + 1,
    }));
    const stale = await readDashboardWorkspace({
      name: "Fixture",
      database: f.database,
    });
    expect(stale.proposals[0]).toMatchObject({
      summary: {
        freshness: "stale configuration; retained history only",
        stage: "unknown",
      },
    });
    queue.ingest(
      { ...item, sourceId: "unregistered", projectId: "unknown", id: "999" },
      f.config.revision + 1,
    );
    const before = f.store.events();
    const denied = await readDashboardWorkspace({
      name: "Fixture",
      database: f.database,
    });
    expect(denied.proposals.find((p) => p.issue === "999")).toMatchObject({
      summary: {
        stage: "unknown",
        blocker: "Issue scope is not registered in the current configuration",
        usage: "missing",
      },
    });
    expect(f.store.events()).toEqual(before);
  } finally {
    f.store.close();
  }
});

it("V1a never joins a rebound repository's ledger to historical same-number issues", async () => {
  const f = fixture({
    account: "approved-account",
    creditEnforcement: "none",
    acceptResponseOvershoot: false,
    maxCycles: 10,
  });
  try {
    createOrchestrationProposalQueue({
      store: f.store,
      namespace: f.config.id,
    }).ingest(
      {
        sourceId: "github",
        projectId: "api",
        id: "306",
        kind: "issue",
        title: "Original repository",
        body: "private",
        updatedAt: "2026-11-11T20:00:00Z",
        url: "https://github.com/fixture/api/issues/306",
        revision: "a".repeat(64),
        feedback: [],
        dependencies: [],
      },
      f.config.revision,
    );
    const hub = {
      kind: "github" as const,
      repository: "fixture/replacement",
    };
    updateWorkspaceConfiguration(f.store, f.config.revision, (c) => ({
      ...c,
      projects: c.projects.map((p) => ({ ...p, hub })),
      discovery: c.discovery.map((s) => ({ ...s, hub })),
    }));
    const issue = nativeIssueIdentity(hub, "306");
    f.put(issueLimitsKey(f.config.id, issue), {
      schemaVersion: 1,
      issue,
      account: "approved-account",
      creditEnforcement: "none",
      historicalUsageKnown: true,
      historicalNanoAiu: 99e9,
      historicalCycles: 7,
      cycles: [],
      invocations: [],
    });
    const before = f.store.events();
    const result = await readDashboardWorkspace({
      name: "Fixture",
      database: f.database,
    });
    expect(result.proposals[0]).toMatchObject({
      summary: {
        cycles: undefined,
        knownSpentCredits: undefined,
        usage: "missing",
        blocker: "Issue scope is not registered in the current configuration",
      },
      issueLimits: {
        cyclesUsed: undefined,
        knownSpentCredits: undefined,
        remainingCredits: undefined,
      },
    });
    expect(f.store.events()).toEqual(before);
  } finally {
    f.store.close();
  }
});

it("V1a withholds stage and review inherited by the real workflow failure writer across proposal revisions", async () => {
  const f = fixture();
  try {
    const queue = createOrchestrationProposalQueue({
      store: f.store,
      namespace: f.config.id,
    });
    const item = {
      sourceId: "github",
      projectId: "api",
      id: "306",
      kind: "issue" as const,
      title: "Scoped correction",
      body: "private",
      updatedAt: "2026-11-11T20:00:00Z",
      url: "https://github.com/fixture/api/issues/306",
      revision: "a".repeat(64),
      feedback: [],
      dependencies: [],
    };
    const original = queue.ingest(item, f.config.revision);
    const key = githubWorkflowKey(f.config.id, "github", "306");
    f.put(key, {
      proposalId: original.id,
      configurationRevision: f.config.revision,
      sourceRevision: original.sourceRevision,
      stage: "orchestration-done",
      sync: "confirmed",
      review: {
        revision: "c".repeat(40),
        attempt: 1,
        findings: ["old finding"],
      },
    });
    const current = queue.ingest(
      { ...item, revision: "b".repeat(64) },
      f.config.revision,
    );
    const writer = createGithubWorkflow({
      configuration: f.config,
      store: f.store,
      transport: async () => {
        throw new Error("No provider request is permitted by this fixture");
      },
    });
    writer.syncFailure(current);
    const before = f.store.events();
    const result = await readDashboardWorkspace({
      name: "Fixture",
      database: f.database,
    });
    expect(result.proposals.find((p) => p.id === current.id)).toMatchObject({
      summary: {
        stage: "unknown",
        blocker: expect.stringContaining("uncertain"),
      },
      review: undefined,
      stageOwner: undefined,
      effectiveState: "blocked",
    });
    expect(f.store.events()).toEqual(before);
  } finally {
    f.store.close();
  }
});
it("V1a serves actual SQLite issue summaries through read-only loopback API and withholds cross-issue accounting", async () => {
  const f = fixture({
    account: "approved-account",
    creditEnforcement: "none",
    acceptResponseOvershoot: false,
    maxCycles: 10,
  });
  const queue = createOrchestrationProposalQueue({
    store: f.store,
    namespace: f.config.id,
  });
  const proposal = queue.ingest(
    {
      sourceId: "github",
      projectId: "api",
      id: "306",
      kind: "issue",
      title: "Actual local fixture",
      body: "secret-body",
      updatedAt: "2026-11-11T20:00:00Z",
      url: "https://github.com/fixture/api/issues/306",
      revision: "a".repeat(64),
      feedback: [],
      dependencies: [],
    },
    f.config.revision,
  );
  const issue = nativeIssueIdentity(f.source.hub, "306");
  const ledger = {
    schemaVersion: 1,
    issue,
    account: "approved-account",
    creditEnforcement: "none",
    historicalUsageKnown: true,
    historicalNanoAiu: 12e9,
    historicalCycles: 6,
    cycles: [],
    invocations: [],
  };
  const key = issueLimitsKey(f.config.id, issue);
  f.put(key, { ...ledger, issue: nativeIssueIdentity(f.source.hub, "999") });
  const wrong = await readDashboardWorkspace({
    name: "Fixture",
    database: f.database,
  });
  expect(wrong.proposals[0]?.summary).toMatchObject({
    cycles: undefined,
    knownSpentCredits: undefined,
    usage: "missing",
    accountingDiagnostic:
      "Accounting identity does not match registered issue scope",
  });
  f.put(key, ledger);
  f.put(githubWorkflowKey(f.config.id, "github", "306"), {
    proposalId: proposal.id,
    configurationRevision: f.config.revision,
    sourceRevision: proposal.sourceRevision,
    stage: "orchestration-reviewing",
    sync: "confirmed",
  });
  const before = f.store.events();
  const service = await startOrchestrationDashboard({
    workspaces: [{ name: "Fixture", database: f.database }],
    port: 0,
  });
  try {
    const response = await fetch(service.url + "/api/state");
    expect(response.status).toBe(200);
    const payload = z
      .object({
        projects: z.array(
          z.object({
            proposals: z.array(
              z.object({ summary: z.record(z.string(), z.unknown()) }),
            ),
            snapshot: z.object({ sequence: z.number() }),
          }),
        ),
      })
      .parse(await response.json());
    expect(payload.projects[0]!.proposals[0]!.summary).toMatchObject({
      cycles: 6,
      knownSpentCredits: 12,
      usage: "known",
      stage: "orchestration-reviewing",
      accountingAt: "2026-11-11T21:00:00.000Z",
    });
    expect(payload.projects[0]!.snapshot.sequence).toBe(
      before.at(-1)?.sequence,
    );
    expect(JSON.stringify(payload)).not.toContain("secret-body");
    expect(
      (await fetch(service.url + "/api/state", { method: "POST" })).status,
    ).toBe(405);
    expect((await fetch(service.url + "/api/state?issue=999")).status).toBe(
      404,
    );
    expect(
      (
        await fetch(service.url + "/api/state", {
          headers: { Origin: "https://other.invalid" },
        })
      ).status,
    ).toBe(403);
    expect(f.store.events()).toEqual(before);
  } finally {
    await service.close();
    f.store.close();
  }
});
