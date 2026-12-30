import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  digest,
  normalizeOrchestrationFailure,
  workerReceiptSchema,
  type OrchestrationWorkerReceipt,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import type { WorkspaceStore } from "./OrchestrationWorkspaceContract.js";
import { buildInitialReviewEvidence } from "./OrchestrationReviewEvidence.js";
import {
  copilotModelObservationSchema,
  type CopilotModelObservation,
} from "./OrchestrationCopilotUsage.js";
import {
  classifyPostPrReview,
  initialReviewInstructions,
  postPrReviewContractSchema,
} from "./OrchestrationReviewVerdict.js";

export interface NativeReviewValidation {
  state: string;
  evaluatedScope: number;
  checks: unknown[];
  diagnostic?: string;
}

export interface NativeReviewResult {
  state: "clean" | "failed" | "unknown" | "exhausted";
  revision: string;
  findings: string[];
  evidence: string;
  /** Implementation attempts, including the implementation supplied by the caller. */
  attempts: number;
}

export interface NativeReviewStage {
  stage: "planning" | "reviewing" | "implementing" | "blocked";
  revision: string;
  attempt: number;
  findings: string[];
  findingsSource?: "host-validation" | "review";
  reason?: string;
}

export interface NativeReviewLoopOptions {
  store: Pick<WorkspaceStore, "read" | "compareAndSwap">;
  namespace: string;
  /** Stable host run identity, not a proposal/configuration revision. */
  runKey: string;
  proposalId: string;
  proposalDigest: string;
  sourceRevision: string;
  configurationRevision: number;
  request: OrchestrationWorkerRequest;
  revision: string;
  /** Includes the already performed initial implementation; defaults to ten. */
  maxIterations?: number;
  planRepairs?: boolean;
  repairValidation?: boolean;
  resumeUnadmittedFix?: {
    recordDigest: string;
    invocation: string;
    proofDigest: string;
  };
  timeoutMs: number;
  signal: AbortSignal;
  execute: (
    request: OrchestrationWorkerRequest,
    signal: AbortSignal,
  ) => Promise<OrchestrationWorkerReceipt>;
  resolveRevision: (signal: AbortSignal) => Promise<string>;
  validate: (
    revision: string,
    signal: AbortSignal,
  ) => Promise<NativeReviewValidation | null>;
  assertCurrent: () => Promise<void>;
  readModelObservation?: (invocation: {
    invocation: string;
    intent: string;
    requestDigest: string;
    stage: "implement" | "fix" | "review";
  }) => CopilotModelObservation | undefined;
  onStage?: (event: NativeReviewStage) => Promise<void>;
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const bindingSchema = z.strictObject({
  namespace: z.string().min(1),
  runKey: z.string().min(1),
  proposalId: z.string().min(1),
  proposalDigest: z.string().min(1),
  sourceRevision: z.string().min(1),
  configurationRevision: z.number().int().positive(),
  originalRequestDigest: hash,
  taskDigest: hash,
  approvedArtifactsDigest: hash,
});
const recordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  trust: z.literal("trusted-local"),
  backendAttested: z.literal(false),
  binding: bindingSchema,
  bindingDigest: hash,
  initialRevision: commit,
  revision: commit,
  maxIterations: z.number().int().min(1).max(100),
  attempts: z.number().int().min(1).max(100),
  deadline: z.number().int().positive(),
  state: z.enum(["running", "clean", "failed", "unknown", "exhausted"]),
  findings: z.array(z.string()),
  findingsSource: z.enum(["host-validation", "review"]).optional(),
  executionWindows: z
    .array(
      z.strictObject({
        previousDeadline: z.number().int().positive(),
        deadline: z.number().int().positive(),
        invocation: z.string().min(1),
        recordDigest: z.string().regex(/^[a-f0-9]{64}$/),
        proofDigest: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .optional(),
  evidence: z.string(),
  history: z
    .array(
      z.strictObject({
        stage: z.enum(["plan", "review", "fix"]),
        attempt: z.number().int().min(1).max(100),
        revision: commit,
        bindingDigest: hash,
        invocation: z.string().min(1),
        intent: hash,
        requestDigest: hash,
        state: z.enum(["reserved", "completed", "failed", "unknown"]),
        receipt: workerReceiptSchema.optional(),
        resultingRevision: commit.optional(),
        validationDigest: hash.optional(),
        // Keep malformed present metadata visible so consumers can fail closed.
        reviewContract: z.unknown().optional(),
        reviewVerdict: z.unknown().optional(),
      }),
    )
    .max(298),
  notifications: z.array(hash).max(301),
  blockedNotified: z.boolean(),
});

export type NativeReviewRecord = z.infer<typeof recordSchema>;

function parseNativeReviewRecord(value: unknown): NativeReviewRecord {
  const record = recordSchema.parse(value);
  // The legacy receipt schema trims text. Validate with it, but never let that
  // projection erase bytes (including an oversized prefix) from marked reviews.
  const raw = value as NativeReviewRecord;
  record.history.forEach((entry, index) => {
    if (
      entry.stage === "review" &&
      entry.receipt &&
      (Object.hasOwn(entry, "reviewContract") ||
        Object.hasOwn(entry, "reviewVerdict"))
    )
      entry.receipt = structuredClone(raw.history[index]!.receipt!);
  });
  return record;
}

/** Additive trusted-local mode: historical unmarked records keep legacy checks. */
export function hasCleanInitialReviewEvidence(
  record: NativeReviewRecord,
): boolean {
  const marked = record.history.some(
    (entry) =>
      Object.hasOwn(entry, "reviewContract") ||
      Object.hasOwn(entry, "reviewVerdict"),
  );
  if (!marked) return true;
  const last = record.history.at(-1);
  const contract = postPrReviewContractSchema.safeParse(last?.reviewContract);
  if (
    record.state !== "clean" ||
    record.bindingDigest !== digest(record.binding) ||
    record.findings.length ||
    last?.stage !== "review" ||
    last.state !== "completed" ||
    last.bindingDigest !== record.bindingDigest ||
    last.revision !== record.revision ||
    last.resultingRevision !== record.revision ||
    last.receipt?.kind !== "completed" ||
    last.receipt.findings.length ||
    Object.keys(last.receipt.amendments ?? {}).length ||
    !contract.success
  )
    return false;
  const classified = classifyPostPrReview(
    last.receipt,
    contract.data.envelopeDigest,
  );
  return (
    classified.clean &&
    last.reviewVerdict !== undefined &&
    digest(classified.verdict) === digest(last.reviewVerdict)
  );
}

export function expiredUnadmittedNativeFix(
  record: NativeReviewRecord | null,
  now = Date.now(),
) {
  const last = record?.history.at(-1);
  const plan = record?.history.at(-2);
  return record?.state === "unknown" &&
    record.deadline <= now &&
    last?.stage === "fix" &&
    last.state === "reserved" &&
    !last.receipt &&
    !last.resultingRevision &&
    last.revision === record.revision &&
    last.bindingDigest === record.bindingDigest &&
    plan?.stage === "plan" &&
    plan.state === "completed" &&
    plan.receipt?.kind === "completed" &&
    !Object.keys(plan.receipt.amendments ?? {}).length &&
    !plan.receipt.findings.some((finding) =>
      finding.trimStart().startsWith("APPROVAL_REQUIRED:"),
    ) &&
    plan.bindingDigest === record.bindingDigest &&
    plan.revision === record.revision &&
    plan.resultingRevision === record.revision &&
    plan.attempt === last.attempt &&
    !record.executionWindows?.some(
      (window) => window.invocation === last.invocation,
    )
    ? last
    : null;
}

export function readNativeReviewRecord(
  store: Pick<WorkspaceStore, "read">,
  key: string,
): NativeReviewRecord | null {
  const value = store.read(key).value;
  return value === null ? null : parseNativeReviewRecord(value);
}

export const nativeReviewKey = (namespace: string, runKey: string): string =>
  `native-local-review/${digest([namespace, runKey])}`;

export const reviewModelDiversitySchema = z.strictObject({
  implementerInvocation: z.string().optional(),
  implementer: copilotModelObservationSchema.optional(),
  reviewer: copilotModelObservationSchema.optional(),
  relationship: z.enum(["same-family", "different-family", "unknown"]),
});
const modelDiversitySchema = reviewModelDiversitySchema;

/** Never inferred from configuration: two distinct host sessions, both resolved. */
export function relateReviewModels(
  implementer: CopilotModelObservation | undefined,
  reviewer: CopilotModelObservation | undefined,
): "same-family" | "different-family" | "unknown" {
  if (
    !implementer ||
    !reviewer ||
    implementer.sessionId === reviewer.sessionId ||
    implementer.family === "unknown" ||
    reviewer.family === "unknown"
  )
    return "unknown";
  return implementer.family === reviewer.family
    ? "same-family"
    : "different-family";
}

type ReviewModelBinding = Pick<
  NativeReviewRecord["history"][number],
  "bindingDigest" | "invocation" | "requestDigest" | "revision"
>;
type ReviewModelDiversity = z.infer<typeof modelDiversitySchema>;

const nativeReviewModelKey = ({
  bindingDigest,
  invocation,
  requestDigest,
  revision,
}: ReviewModelBinding) =>
  `native-local-review-model/${digest([bindingDigest, invocation, requestDigest, revision])}`;

export function readNativeReviewModelDiversity(
  store: Pick<WorkspaceStore, "read">,
  entry: ReviewModelBinding,
): ReviewModelDiversity {
  const parsed = modelDiversitySchema.safeParse(
    store.read(nativeReviewModelKey(entry)).value,
  );
  return parsed.success ? parsed.data : { relationship: "unknown" };
}

/**
 * Host-only trusted-local review, not independent-backend attestation or acceptance.
 * The supplied executor must route review/fix to the named DevSquad worker.
 * Reservations are deliberately non-replayable, even after an interrupted callback.
 */
export async function runNativeReviewLoop(
  options: NativeReviewLoopOptions,
): Promise<NativeReviewResult> {
  const maxIterations = z
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(options.maxIterations === undefined ? 10 : options.maxIterations);
  z.number().int().positive().max(3_600_000).parse(options.timeoutMs);
  commit.parse(options.revision);
  const original = structuredClone(options.request);
  if (original.stage !== "implement" || !original.artifacts.plan?.trim())
    throw new Error(
      "Native review requires the original approved implementation plan",
    );
  const binding = bindingSchema.parse({
    namespace: options.namespace,
    runKey: options.runKey,
    proposalId: options.proposalId,
    proposalDigest: options.proposalDigest,
    sourceRevision: options.sourceRevision,
    configurationRevision: options.configurationRevision,
    originalRequestDigest: digest(original),
    taskDigest: digest(original.task),
    approvedArtifactsDigest: digest(original.artifacts),
  });
  const bindingDigest = digest(binding);
  const key = nativeReviewKey(options.namespace, options.runKey);
  const snapshot = options.store.read(key);
  let version = snapshot.version;
  let record: NativeReviewRecord =
    snapshot.value == null
      ? {
          schemaVersion: 1,
          trust: "trusted-local",
          backendAttested: false,
          binding,
          bindingDigest,
          initialRevision: options.revision,
          revision: options.revision,
          maxIterations,
          attempts: 1,
          deadline: Date.now() + options.timeoutMs,
          state: "running",
          findings: [],
          evidence:
            "Initial implementation supplied by host; validation pending",
          history: [],
          notifications: [],
          blockedNotified: false,
        }
      : parseNativeReviewRecord(snapshot.value);
  const write = () => {
    if (
      !options.store.compareAndSwap(key, version, structuredClone(record), {
        kind: "native-local-review",
        at: new Date().toISOString(),
      })
    )
      throw new Error("Native review reservation/result conflict");
    version++;
  };
  const result = (): NativeReviewResult => ({
    state: record.state === "running" ? "unknown" : record.state,
    revision: record.revision,
    findings: [...record.findings],
    evidence: record.evidence,
    attempts: record.attempts,
  });
  let resumeFix = false;
  if (options.resumeUnadmittedFix) {
    const proof = options.resumeUnadmittedFix;
    const pending = expiredUnadmittedNativeFix(record);
    if (
      !pending ||
      pending.invocation !== proof.invocation ||
      digest(snapshot.value) !== proof.recordDigest ||
      !/^[a-f0-9]{64}$/.test(proof.proofDigest) ||
      record.bindingDigest !== digest(record.binding) ||
      record.bindingDigest !== bindingDigest ||
      record.maxIterations !== maxIterations ||
      record.revision !== options.revision ||
      options.signal.aborted
    )
      throw new Error("Unadmitted repair continuation proof changed");
    const deadline = Date.now() + options.timeoutMs;
    record.executionWindows = [
      ...(record.executionWindows ?? []),
      {
        previousDeadline: record.deadline,
        deadline,
        invocation: pending.invocation,
        recordDigest: proof.recordDigest,
        proofDigest: proof.proofDigest,
      },
    ];
    record.deadline = deadline;
    record.state = "running";
    write();
    resumeFix = true;
  }
  const remaining = Math.min(
    options.timeoutMs,
    Math.max(0, record.deadline - Date.now()),
  );
  const signal = AbortSignal.any([
    options.signal,
    AbortSignal.timeout(remaining),
  ]);
  const wait = async <T>(promise: Promise<T>): Promise<T> => {
    if (signal.aborted) {
      void promise.catch(() => {});
      throw new Error("Native review canceled or deadline exhausted");
    }
    let aborted: (() => void) | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          aborted = () =>
            reject(new Error("Native review canceled or deadline exhausted"));
          signal.addEventListener("abort", aborted, { once: true });
        }),
      ]);
    } finally {
      if (aborted) signal.removeEventListener("abort", aborted);
    }
  };
  const current = async () => {
    if (signal.aborted || Date.now() >= record.deadline)
      throw new Error("Native review canceled or deadline exhausted");
    await wait(options.assertCurrent());
    if (signal.aborted || Date.now() >= record.deadline)
      throw new Error("Native review canceled or deadline exhausted");
  };
  const notify = async (stage: NativeReviewStage["stage"], reason?: string) => {
    if (!options.onStage) return;
    const event: NativeReviewStage = {
      stage,
      revision: record.revision,
      attempt: record.attempts,
      findings: [...record.findings],
      ...(record.findingsSource
        ? { findingsSource: record.findingsSource }
        : {}),
      ...(reason ? { reason } : {}),
    };
    const eventDigest = digest(event);
    if (
      stage === "blocked"
        ? record.blockedNotified
        : record.notifications.includes(eventDigest)
    )
      return;
    if (stage === "blocked") record.blockedNotified = true;
    else record.notifications.push(eventDigest);
    // At-most-once notification admission: a failed comment/label write cannot replay a model.
    write();
    await wait(options.onStage(event));
  };
  const block = async (
    state: "failed" | "unknown" | "exhausted",
    evidence: string,
  ) => {
    record.state = state;
    record.evidence = evidence;
    write();
    try {
      await notify("blocked", evidence);
    } catch (error) {
      record.state = "unknown";
      record.evidence = `${evidence}; blocked notification failed: ${String(error)}`;
      write();
    }
    return result();
  };
  const exactRevision = async (expected: string) => {
    await current();
    const actual = await wait(options.resolveRevision(signal));
    await current();
    commit.parse(actual);
    if (actual !== expected)
      throw new Error(
        "Native review commit changed; stale or editing reviewer rejected",
      );
  };
  const validationFor = async (revision: string) => {
    await exactRevision(revision);
    const validation = await wait(options.validate(revision, signal));
    await exactRevision(revision);
    const checks = z
      .array(z.object({ state: z.enum(["passed", "failed"]) }))
      .nonempty()
      .safeParse(validation?.checks);
    if (
      !validation ||
      (validation.state !== "passed" &&
        !(options.repairValidation && validation.state === "failed")) ||
      !Number.isInteger(validation.evaluatedScope) ||
      validation.evaluatedScope <= 0 ||
      !checks.success ||
      (validation.state === "failed" &&
        !checks.data.some((check) => check.state === "failed")) ||
      (validation.state === "passed" &&
        checks.data.some((check) => check.state !== "passed"))
    )
      throw new Error(
        "Native review requires positive host local validation with evaluated scope",
      );
    return structuredClone(validation);
  };
  const invoke = async (
    stage: "plan" | "review" | "fix",
    validation: NativeReviewValidation,
  ) => {
    await exactRevision(record.revision);
    const previous = record.history.at(stage === "fix" && resumeFix ? -2 : -1);
    const repairPlan =
      previous?.stage === "plan" && previous.receipt?.kind === "completed"
        ? previous.receipt.artifact
        : undefined;
    const request: OrchestrationWorkerRequest = {
      ...structuredClone(original),
      stage,
      task: {
        ...structuredClone(original.task),
        ...(stage === "review"
          ? {
              brief: `${original.task.brief}\n\nReview instruction: Prefix any finding requiring changes to the approved plan or task scopes with APPROVAL_REQUIRED:. Do not change approved artifacts or widen scopes.\n${initialReviewInstructions}`,
            }
          : stage === "plan"
            ? {
                brief: `${original.task.brief}\n\nPrepare a concrete repair plan for the retained reviewer findings within the unchanged approved plan and literal file scopes. Do not edit files. Any approval or scope expansion must be returned as an amendment; it cannot authorize implementation. Your artifact is a subordinate repair plan, not a replacement for the user-approved plan.`,
              }
            : {}),
      },
      revision: record.revision,
      invocation: `native-${stage}-${randomUUID()}`,
      intent: digest({
        bindingDigest,
        revision: record.revision,
        attempt: record.attempts,
        stage,
        validation,
        findings: record.findings,
      }),
      artifacts: {
        ...structuredClone(original.artifacts),
        verify: JSON.stringify({
          revision: record.revision,
          validation,
          approvedArtifacts: original.artifacts,
          originalImplementationInvocation: original.invocation,
          originalImplementationRequestDigest: binding.originalRequestDigest,
          trust: "trusted-local",
          backendAttested: false,
        }),
      },
      failures:
        stage === "fix" || stage === "plan"
          ? [
              ...original.failures,
              ...record.findings,
              ...(stage === "fix" && repairPlan
                ? [`Scoped repair plan: ${repairPlan}`]
                : []),
            ]
          : [...original.failures],
    };
    let reviewContract: z.infer<typeof postPrReviewContractSchema> | undefined;
    if (stage === "review") {
      const evidenceBinding = buildInitialReviewEvidence(request, {
        binding,
        bindingDigest,
        initialRevision: record.initialRevision,
        attempt: record.attempts,
        originalRequest: original,
      });
      reviewContract = {
        schemaVersion: 1,
        envelopeDigest: digest(evidenceBinding),
      };
      request.artifacts.verify = JSON.stringify({
        ...JSON.parse(request.artifacts.verify!),
        evidenceBinding,
        reviewContract,
      });
    }
    const last = record.history.at(-1);
    const producer =
      stage !== "review"
        ? undefined
        : last?.stage === "fix" &&
            last.attempt === record.attempts &&
            last.state === "completed" &&
            last.bindingDigest === bindingDigest &&
            last.resultingRevision === record.revision
          ? { ...last, stage: "fix" as const }
          : record.attempts === 1 && record.initialRevision === record.revision
            ? {
                ...original,
                stage: "implement" as const,
                requestDigest: digest(original),
              }
            : undefined;
    const entry: NativeReviewRecord["history"][number] = {
      stage,
      attempt: record.attempts,
      revision: record.revision,
      bindingDigest,
      invocation: request.invocation,
      intent: request.intent,
      requestDigest: digest(request),
      validationDigest: digest(validation),
      state: "reserved",
      ...(reviewContract ? { reviewContract } : {}),
    };
    record.history.push(entry);
    record.state = "running";
    write();
    await notify(
      stage === "review"
        ? "reviewing"
        : stage === "plan"
          ? "planning"
          : "implementing",
    );
    await exactRevision(record.revision);
    write();
    const rawReceipt = await wait(options.execute(request, signal));
    const parsedReceipt = workerReceiptSchema.parse(rawReceipt);
    // Validate without replacing the initial review's retained raw artifact.
    const receipt = stage === "review" ? rawReceipt : parsedReceipt;
    if (digest(request) !== entry.requestDigest)
      throw new Error("Native review invocation request binding changed");
    await current();
    const actual = await wait(options.resolveRevision(signal));
    commit.parse(actual);
    entry.receipt = receipt;
    entry.state = receipt.kind;
    entry.resultingRevision = actual;
    const assessment = reviewContract
      ? classifyPostPrReview(receipt, reviewContract.envelopeDigest)
      : undefined;
    if (assessment) entry.reviewVerdict = assessment.verdict;
    // Retain the completed receipt before comments or any next invocation.
    write();
    if (stage === "review" && options.readModelObservation) {
      try {
        const implementer = producer && options.readModelObservation(producer);
        const reviewer = options.readModelObservation({ ...entry, stage });
        const relationship =
          actual === entry.revision
            ? relateReviewModels(implementer, reviewer)
            : "unknown";
        const evidence = modelDiversitySchema.parse({
          ...(producer ? { implementerInvocation: producer.invocation } : {}),
          ...(implementer ? { implementer } : {}),
          ...(reviewer ? { reviewer } : {}),
          relationship,
        });
        if (
          !options.store.compareAndSwap(
            nativeReviewModelKey(entry),
            0,
            evidence,
            {
              kind: "native-local-review-model",
              at: new Date().toISOString(),
            },
          )
        )
          throw new Error("Review model record was not admitted");
      } catch {
        process.emitWarning(
          "Optional native review model evidence could not be recorded",
        );
      }
    }
    if (stage !== "fix" && actual !== record.revision)
      throw new Error(
        "Native review commit changed; editing reviewer rejected",
      );
    return { receipt, actual, entry, assessment };
  };

  try {
    if (
      record.bindingDigest !== digest(record.binding) ||
      record.bindingDigest !== bindingDigest ||
      record.maxIterations !== maxIterations ||
      record.revision !== options.revision
    )
      return await block(
        "failed",
        "Native review binding changed; retained attempt budget cannot reset",
      );
    if (snapshot.value != null && !resumeFix) {
      if (record.state === "running")
        return await block(
          "unknown",
          "Native review reservation outcome unknown; no replay",
        );
      if (record.state !== "clean") {
        await notify("blocked", record.evidence);
        return result();
      }
      await exactRevision(record.revision);
      const last = record.history.at(-1);
      if (
        last?.stage !== "review" ||
        last.state !== "completed" ||
        last.bindingDigest !== bindingDigest ||
        last.revision !== record.revision ||
        last.resultingRevision !== record.revision ||
        last.receipt?.kind !== "completed" ||
        last.receipt.findings.length !== 0 ||
        record.findings.length !== 0 ||
        !hasCleanInitialReviewEvidence(record)
      )
        return await block(
          "unknown",
          "Retained clean review lacks exact completed invocation evidence",
        );
      return result();
    }
    write();
    let validation = await validationFor(record.revision);
    if (resumeFix) {
      const fixed = await invoke("fix", validation);
      resumeFix = false;
      if (
        fixed.receipt.kind !== "completed" ||
        Object.keys(fixed.receipt.amendments ?? {}).length ||
        fixed.actual === record.revision
      )
        return await block(
          "unknown",
          "Resumed repair lacks a completed unchanged-scope new revision",
        );
      record.revision = fixed.actual;
      write();
      validation = await validationFor(record.revision);
    }
    while (true) {
      if (validation.state === "failed") {
        const finding = `Host local validation failed: ${validation.diagnostic ?? ""}`;
        if (
          !validation.diagnostic?.trim() ||
          (record.history.some((entry) => entry.stage === "fix") &&
            record.findings.some(
              (previous) =>
                normalizeOrchestrationFailure(previous) ===
                normalizeOrchestrationFailure(finding),
            ))
        )
          return await block(
            "failed",
            "Missing diagnostic or repeated host validation failure; no further repair",
          );
        record.findings = [finding];
        record.findingsSource = "host-validation";
        record.evidence = finding;
        write();
      } else {
        const reviewed = await invoke("review", validation);
        if (reviewed.receipt.kind !== "completed")
          return await block(
            reviewed.receipt.kind,
            reviewed.receipt.kind === "failed"
              ? `${reviewed.receipt.signature}: ${reviewed.receipt.evidence}`
              : reviewed.receipt.reason,
          );
        record.findings = [...reviewed.receipt.findings];
        record.findingsSource = "review";
        record.evidence = reviewed.receipt.artifact;
        write();
        await notify("reviewing");
        await exactRevision(record.revision);
        if (
          Object.keys(reviewed.receipt.amendments ?? {}).length ||
          record.findings.some((finding) =>
            finding.trimStart().startsWith("APPROVAL_REQUIRED:"),
          )
        )
          return await block(
            "failed",
            "Approved plan/scope expansion requires new user approval",
          );
        const verdict = reviewed.assessment!.verdict;
        if (verdict.outcome !== "assessed")
          return await block(
            verdict.outcome === "unknown" ? "unknown" : "failed",
            verdict.reason,
          );
        if (!record.findings.length) {
          record.state = "clean";
          write();
          return result();
        }
      }
      if (record.attempts >= record.maxIterations)
        return await block(
          "exhausted",
          `Iteration limit reached (${record.maxIterations}); remaining findings require human input. ${record.evidence}`,
        );
      record.attempts++;
      if (options.planRepairs) {
        const planned = await invoke("plan", validation);
        if (planned.receipt.kind !== "completed")
          return await block(
            planned.receipt.kind,
            planned.receipt.kind === "failed"
              ? `${planned.receipt.signature}: ${planned.receipt.evidence}`
              : planned.receipt.reason,
          );
        if (
          Object.keys(planned.receipt.amendments ?? {}).length ||
          planned.receipt.findings.some((finding) =>
            finding.trimStart().startsWith("APPROVAL_REQUIRED:"),
          )
        )
          return await block(
            "failed",
            "Approved plan/scope expansion requires new user approval",
          );
      }
      const fixed = await invoke("fix", validation);
      if (fixed.receipt.kind !== "completed")
        return await block(
          fixed.receipt.kind,
          fixed.receipt.kind === "failed"
            ? `${fixed.receipt.signature}: ${fixed.receipt.evidence}`
            : fixed.receipt.reason,
        );
      if (Object.keys(fixed.receipt.amendments ?? {}).length)
        return await block(
          "failed",
          "Approved plan/scope expansion requires new user approval",
        );
      if (fixed.actual === record.revision)
        return await block(
          "failed",
          "Fix did not produce a new committed revision",
        );
      record.revision = fixed.actual;
      write();
      validation = await validationFor(record.revision);
    }
  } catch (error) {
    try {
      return await block("unknown", String(error));
    } catch {
      // A stale CAS owner must never overwrite a winner's reservation or report clean.
      return {
        ...result(),
        state: "unknown",
        evidence: `Native review result could not be persisted: ${String(error)}`,
      };
    }
  }
}
