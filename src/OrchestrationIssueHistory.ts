import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { digest } from "./MultiProjectProtocol.js";
import { parseCopilotIssueUsage } from "./OrchestrationCopilotUsage.js";
import { createOrchestrationProposalTask } from "./OrchestrationNativeHost.js";
import { createOrchestrationProposalQueue } from "./OrchestrationProposal.js";
import {
  issueLimitsKey,
  issueLimitsRecordSchema,
  nativeIssueIdentity,
} from "./OrchestrationIssueLimits.js";
import {
  OrchestrationWorkspaceStore,
  readWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import { parseWorkspaceConfiguration } from "./OrchestrationWorkspaceContract.js";
import {
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
} from "./OrchestrationOperations.js";
import { buildLogFilename } from "./run.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceSchema = z.strictObject({
  projectId: z.string().min(1),
  itemId: z.string().regex(/^[1-9]\d*$/),
  configurationRevision: z.number().int().positive(),
  launches: z
    .array(
      z
        .strictObject({
          key: z.string().regex(/^local-execution\/[a-f0-9]{64}$/),
          version: z.number().int().positive(),
          digest: hash,
          sessionId: z.string().uuid().optional(),
          sessionDigest: hash.optional(),
        })
        .refine((value) => !!value.sessionId === !!value.sessionDigest),
    )
    .max(199),
});
const launchSchema = z.object({
  projectId: z.string(),
  taskId: z.string(),
  stage: z.enum(["specify", "plan", "decompose", "implement", "review", "fix"]),
  branch: z.string(),
  configurationRevision: z.number(),
  outcome: z.enum(["completed", "failed", "unknown"]),
  requestedModel: z.object({ id: z.string() }),
});

/** Audits retained billing without changing any invocation, task, approval or replay decision. */
export function reconcileIssueAccounting(
  store: OrchestrationWorkspaceStore,
  input: unknown,
) {
  const evidence = evidenceSchema.parse(input);
  const configurationRecord = store.read("workspace:configuration");
  const configuration = readWorkspaceConfiguration(store);
  const project = configuration.projects.find(
    (project) => project.id === evidence.projectId,
  );
  const policy = configuration.runtime.issueLimits;
  if (
    !project ||
    !policy ||
    (policy.creditEnforcement !== "none" && !policy.monthlyAllowance) ||
    configuration.revision !== evidence.configurationRevision
  )
    throw new Error(
      "Current revisioned project and issue policy (with verified allowance when capped) are required",
    );
  const ownerKey = `service-owner/${orchestrationServiceDigest(configuration.id)}`;
  const owner = store.read(ownerKey);
  if (
    !owner.value ||
    typeof owner.value !== "object" ||
    !("state" in owner.value) ||
    owner.value.state !== "released" ||
    readOrchestrationOperationSummary(store, configuration.id).reserved !== 0
  )
    throw new Error("Stop and settle the service before historical accounting");
  let guarded = store
    .withGuard({
      key: ownerKey,
      version: owner.version,
      valueDigest: orchestrationServiceDigest(owner.value),
    })
    .withGuard({
      key: "workspace:configuration",
      version: configurationRecord.version,
      valueDigest: orchestrationServiceDigest(configurationRecord.value),
    });
  const configurations = store.inspectRecordHistory("workspace:configuration");
  const launches = store.inspectRecords("local-execution/", 200);
  const settlements = store.inspectRecords("planning-settlement/", 200);
  if (
    [configurations, launches, settlements].some(
      (entries) => entries.length >= 200,
    )
  )
    throw new Error(
      "Historical evidence exceeds the bounded complete audit scope",
    );
  const versions = configurations.map((entry) =>
    parseWorkspaceConfiguration(entry.value),
  );
  const queueKey = `intake:queue:${digest(configuration.id)}`;
  const queueRecord = store.read(queueKey);
  guarded = guarded.withGuard({
    key: queueKey,
    version: queueRecord.version,
    valueDigest: orchestrationServiceDigest(queueRecord.value),
  });
  const proposals = createOrchestrationProposalQueue({
    store,
    namespace: configuration.id,
  }).list();
  const proposalDigest = digest(proposals);
  const expected = new Map<string, Set<string>>();
  for (const entry of proposals) {
    const config = versions.find(
      (candidate) =>
        candidate.revision === entry.proposal.configurationRevision,
    );
    if (!config)
      throw new Error("Original proposal configuration history is missing");
    const oldProject = config.projects.find(
      (candidate) => candidate.id === entry.item.projectId,
    );
    if (!oldProject) throw new Error("Original proposal project is missing");
    const identity = nativeIssueIdentity(oldProject.hub, entry.item.id);
    const templates = [
      ...config.taskTemplates.filter(
        (task) => task.projectId === oldProject.id,
      ),
      ...(config.runtime.planningOverrides ?? [])
        .filter(
          (rule) =>
            rule.sourceId === entry.item.sourceId &&
            rule.itemId === entry.item.id,
        )
        .map((rule) => rule.template),
    ];
    for (const template of templates) {
      const task = createOrchestrationProposalTask(
        template,
        entry.item,
        config.revision,
      );
      const key = digest([
        oldProject.id,
        config.revision,
        task.id,
        task.branch,
      ]);
      const identities = expected.get(key) ?? new Set<string>();
      identities.add(identity);
      expected.set(key, identities);
    }
  }
  const issue = nativeIssueIdentity(project.hub, evidence.itemId);
  const selected = launches.filter((row) => {
    const parsed = launchSchema.safeParse(row.value);
    if (!parsed.success) {
      if (
        row.value &&
        typeof row.value === "object" &&
        "projectId" in row.value &&
        row.value.projectId === project.id
      )
        throw new Error(
          "An issue launch is active or has incomplete historical evidence",
        );
      return false;
    }
    const value = parsed.data;
    const identities = expected.get(
      digest([
        value.projectId,
        value.configurationRevision,
        value.taskId,
        value.branch,
      ]),
    );
    if (
      value.projectId === project.id &&
      (!identities || identities.size !== 1)
    )
      throw new Error(
        "Historical launch lacks an unambiguous original issue/configuration binding",
      );
    return identities?.size === 1 && identities.has(issue);
  });
  if (
    !selected.length ||
    selected.length !== evidence.launches.length ||
    new Set(evidence.launches.map((entry) => entry.key)).size !==
      selected.length
  )
    throw new Error(
      "Historical accounting requires every issue launch exactly once",
    );
  let totalNanoAiu = 0;
  const cycles = new Set<string>();
  const sessions = new Set<string>();
  let latest: { at: number; branch: string; stage: string } | undefined;
  const audited = selected.map((row) => {
    const supplied = evidence.launches.find((entry) => entry.key === row.key);
    const current = store.read(row.key);
    const value = launchSchema.parse(row.value);
    if (
      !supplied ||
      supplied.version !== current.version ||
      supplied.digest !== digest(current.value)
    )
      throw new Error("Historical launch evidence changed");
    guarded = guarded.withGuard({
      key: row.key,
      version: current.version,
      valueDigest: digest(current.value),
    });
    if (value.stage === "fix" || value.stage === "review")
      throw new Error(
        "Historical repair/review cycles require a separately verified full-cycle audit",
      );
    if (supplied.sessionId) {
      if (sessions.has(supplied.sessionId))
        throw new Error("Historical CLI session is duplicated");
      sessions.add(supplied.sessionId);
      const filename = path.join(
        os.homedir(),
        ".copilot",
        "session-state",
        supplied.sessionId,
        "events.jsonl",
      );
      if (
        !fs.statSync(filename).isFile() ||
        fs.statSync(filename).size > 128_000_000
      )
        throw new Error("Bounded original native session evidence is required");
      const text = fs.readFileSync(filename, "utf8");
      const usage = parseCopilotIssueUsage(text, {
        sessionId: supplied.sessionId,
        repositoryRoot: project.repositoryRoot,
        branch: value.branch,
        model: value.requestedModel.id,
      });
      if (usage.sessionDigest !== supplied.sessionDigest)
        throw new Error("Historical native session digest changed");
      const history = store.inspectRecordHistory(row.key);
      const admitted = history.find(
        (entry) =>
          entry.value &&
          typeof entry.value === "object" &&
          "outcome" in entry.value &&
          entry.value.outcome === "admitted",
      );
      const events = text
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { timestamp: string });
      const firstAt = Date.parse(events[0]!.timestamp);
      const lastAt = Date.parse(events.at(-1)!.timestamp);
      if (
        !admitted ||
        !Number.isFinite(firstAt) ||
        !Number.isFinite(lastAt) ||
        firstAt < Date.parse(admitted.at) ||
        lastAt < firstAt ||
        lastAt > Date.parse(row.at)
      )
        throw new Error(
          "Native session is outside the exact admitted launch interval",
        );
      if (usage.totalNanoAiu === undefined)
        throw new Error("Complete historical session credit usage is required");
      totalNanoAiu += usage.totalNanoAiu;
      cycles.add(value.branch);
      const at = Date.parse(row.at);
      if (!latest || at > latest.at)
        latest = { at, branch: value.branch, stage: value.stage };
      return { key: row.key, launchDigest: supplied.digest, usage };
    }
    const matches = settlements.filter((entry) => {
      const value = entry.value;
      return (
        value &&
        typeof value === "object" &&
        "launchKey" in value &&
        value.launchKey === row.key
      );
    });
    if (matches.length !== 1)
      throw new Error(
        "Historical zero usage requires one exact retained settlement",
      );
    const settled = matches[0]!;
    const proof = z
      .object({
        launchKey: z.literal(row.key),
        launchVersion: z.literal(current.version),
        launchDigest: z.literal(supplied.digest),
        kind: z.enum([
          "verified-prelaunch-worktree-failure",
          "verified-prelaunch-plan-command-too-long",
          "verified-pre-model-catalog-authentication",
        ]),
        logDigest: hash,
        catalogLog: z.object({ path: z.string(), digest: hash }).optional(),
      })
      .parse(settled.value);
    if (
      value.stage !==
      (proof.kind === "verified-prelaunch-plan-command-too-long"
        ? "plan"
        : "specify")
    )
      throw new Error(
        "Zero-effect settlement does not match the original planning phase",
      );
    const verifyFile = (filename: string, expectedDigest: string) => {
      const retained = fs.statSync(filename);
      if (
        !retained.isFile() ||
        retained.size > 128_000_000 ||
        digest(fs.readFileSync(filename, "utf8")) !== expectedDigest
      )
        throw new Error(
          "Retained zero-effect settlement log changed or is incomplete",
        );
    };
    const log = path.join(
      project.repositoryRoot,
      ".sandcastle",
      "logs",
      buildLogFilename(
        value.branch,
        undefined,
        `orchestration-${value.projectId}-${value.taskId}-${value.stage}`,
      ),
    );
    verifyFile(log, proof.logDigest);
    if (proof.kind === "verified-pre-model-catalog-authentication") {
      const relative =
        proof.catalogLog &&
        path.relative(
          path.join(os.homedir(), ".copilot", "logs"),
          proof.catalogLog.path,
        );
      if (
        !proof.catalogLog ||
        !relative ||
        relative.startsWith("..") ||
        path.isAbsolute(relative)
      )
        throw new Error(
          "Original bounded catalog-initialization log is required",
        );
      verifyFile(proof.catalogLog.path, proof.catalogLog.digest);
    }
    const snapshot = store.read(settled.key);
    guarded = guarded.withGuard({
      key: settled.key,
      version: snapshot.version,
      valueDigest: digest(snapshot.value),
    });
    return {
      key: row.key,
      launchDigest: supplied.digest,
      zeroUsageProof: digest(proof),
    };
  });
  if (!Number.isSafeInteger(totalNanoAiu) || cycles.size > 10)
    throw new Error(
      "Historical issue usage/cycles exceed supported policy bounds",
    );
  if (
    digest(
      createOrchestrationProposalQueue({
        store: guarded,
        namespace: configuration.id,
      }).list(),
    ) !== proposalDigest
  )
    throw new Error("Proposal issue bindings changed during accounting");
  const key = issueLimitsKey(configuration.id, issue);
  const retained = guarded.read(key);
  const existing =
    retained.value === null
      ? undefined
      : issueLimitsRecordSchema.parse(retained.value);
  if (existing?.cycleBaseline)
    throw new Error(
      "Cannot replace audited history after an explicit cycle baseline",
    );
  if (existing?.invocations.length)
    throw new Error(
      "Cannot replace history after new issue inference has been reserved",
    );
  const record = issueLimitsRecordSchema.parse({
    schemaVersion: 1,
    issue,
    account: policy.account,
    ...(policy.creditEnforcement === "none"
      ? {
          creditEnforcement: "none",
          ...(existing?.allowanceDigest === undefined
            ? {}
            : { allowanceDigest: existing.allowanceDigest }),
          ...(existing?.limitNanoAiu === undefined
            ? {}
            : { limitNanoAiu: existing.limitNanoAiu }),
        }
      : {
          allowanceDigest: digest(policy.monthlyAllowance),
          limitNanoAiu: policy.monthlyAllowance!.credits * 100_000_000,
        }),
    historicalUsageKnown: true,
    historicalNanoAiu: totalNanoAiu,
    historicalCycles: cycles.size,
    cycles: [],
    invocations: [],
    ...(latest
      ? { historicalLast: { branch: latest.branch, stage: latest.stage } }
      : {}),
  });
  const proofKey = `${key}/historical-proof`;
  const proof = {
    schemaVersion: 1,
    issue,
    audited,
    totalNanoAiu,
    cycles: cycles.size,
  };
  const oldProof = guarded.read(proofKey);
  if (oldProof.value !== null && digest(oldProof.value) !== digest(proof))
    throw new Error("Historical issue proof changed");
  if (
    oldProof.value === null &&
    !guarded.compareAndSwap(proofKey, 0, proof, {
      kind: "issue-history-audited",
      at: new Date().toISOString(),
    })
  )
    throw new Error("Issue history ownership changed");
  if (existing && digest(existing) === digest(record)) return record;
  if (
    existing &&
    (existing.account !== record.account ||
      existing.allowanceDigest !== record.allowanceDigest)
  )
    throw new Error(
      "Historical accounting cannot change the approved account/allowance",
    );
  if (
    !guarded.compareAndSwap(key, retained.version, record, {
      kind: "issue-history-bound",
      at: new Date().toISOString(),
    })
  )
    throw new Error("Issue history reservation changed");
  return record;
}

/** Explicit stopped-service maintenance; original history and billing are never erased. */
export function resetHistoricalIssueCycles(
  store: OrchestrationWorkspaceStore,
  input: unknown,
) {
  const evidence = z
    .strictObject({
      projectId: z.string().min(1),
      itemId: z.string().regex(/^[1-9]\d*$/),
      configurationRevision: z.number().int().positive(),
      recordVersion: z.number().int().positive(),
      recordDigest: hash,
      excludedCycles: z.number().int().min(1).max(10),
      reason: z.string().trim().min(1).max(2000),
    })
    .parse(input);
  const configurationRecord = store.read("workspace:configuration");
  const configuration = readWorkspaceConfiguration(store);
  const project = configuration.projects.find(
    (entry) => entry.id === evidence.projectId,
  );
  if (
    !project ||
    !configuration.runtime.issueLimits ||
    evidence.configurationRevision !== configuration.revision
  )
    throw new Error(
      "Current revisioned project and issue policy required for cycle baseline",
    );
  const ownerKey = `service-owner/${orchestrationServiceDigest(configuration.id)}`;
  const owner = store.read(ownerKey);
  if (
    !owner.value ||
    typeof owner.value !== "object" ||
    !("state" in owner.value) ||
    owner.value.state !== "released" ||
    readOrchestrationOperationSummary(store, configuration.id).reserved !== 0
  )
    throw new Error(
      "Stop and settle the service before changing the cycle baseline",
    );
  const issue = nativeIssueIdentity(project.hub, evidence.itemId);
  const key = issueLimitsKey(configuration.id, issue);
  const current = store.read(key);
  const record = issueLimitsRecordSchema.parse(current.value);
  if (record.cycleBaseline?.inputDigest === digest(evidence)) return record;
  if (
    record.issue !== issue ||
    record.cycleBaseline ||
    current.version !== evidence.recordVersion ||
    digest(record) !== evidence.recordDigest ||
    !record.historicalUsageKnown ||
    record.historicalCycles !== evidence.excludedCycles ||
    record.cycles.length ||
    record.invocations.length ||
    record.account !== configuration.runtime.issueLimits.account
  )
    throw new Error(
      "Exact unused audited historical cycles required; no active/new cycles can be reset",
    );
  const at = new Date().toISOString();
  const next = issueLimitsRecordSchema.parse({
    ...record,
    cycleBaseline: {
      excludedHistoricalCycles: evidence.excludedCycles,
      configurationRevision: configuration.revision,
      inputDigest: digest(evidence),
      originalRecordDigest: digest(record),
      reason: evidence.reason,
      at,
    },
  });
  const guarded = store
    .withGuard({
      key: "workspace:configuration",
      version: configurationRecord.version,
      valueDigest: orchestrationServiceDigest(configurationRecord.value),
    })
    .withGuard({
      key: ownerKey,
      version: owner.version,
      valueDigest: orchestrationServiceDigest(owner.value),
    });
  if (
    !guarded.compareAndSwap(key, current.version, next, {
      kind: "issue-historical-cycle-baseline-reset",
      at,
    })
  )
    throw new Error("Issue cycle baseline ownership conflict");
  return next;
}
