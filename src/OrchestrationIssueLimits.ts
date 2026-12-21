import { z } from "zod";
import { copilotModelIdSchema } from "./CopilotModelRouting.js";
import { copilotExecutionControlsSchema } from "./CopilotExecutionControls.js";
import {
  digest,
  type OrchestrationProject,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import type { OrchestrationIntakeStore } from "./OrchestrationProposal.js";

const nanoCredits = z.number().int().nonnegative().safe();
export const issueLimitsPolicySchema = z.strictObject({
  account: z.string().trim().min(1).max(200),
  creditEnforcement: z.enum(["monthly-allowance", "none"]).optional(),
  monthlyAllowance: z
    .strictObject({
      credits: z.number().int().positive().max(9_000_000),
      evidence: z.string().trim().min(1).max(2000),
      verifiedAt: z.iso.datetime(),
    })
    .optional(),
  acceptResponseOvershoot: z.boolean(),
  maxCycles: z.literal(10),
});
export type IssueLimitsPolicy = z.infer<typeof issueLimitsPolicySchema>;

export const issueUsageSchema = z
  .strictObject({
    state: z.enum(["complete", "unknown"]),
    sessionId: z.string().uuid().optional(),
    selectedModel: copilotModelIdSchema.optional(),
    sessionDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    totalNanoAiu: nanoCredits.optional(),
    diagnostic: z.string().max(2000).optional(),
  })
  .refine(
    (usage) =>
      usage.state !== "complete" ||
      (usage.totalNanoAiu !== undefined &&
        !!usage.sessionId &&
        !!usage.sessionDigest),
    "Complete credit usage requires exact session evidence",
  );
export type IssueUsage = z.infer<typeof issueUsageSchema>;

export const issueLimitsRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    issue: z.string().min(1),
    account: z.string().min(1),
    creditEnforcement: z.enum(["monthly-allowance", "none"]).optional(),
    allowanceDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    limitNanoAiu: nanoCredits.optional(),
    historicalUsageKnown: z.boolean(),
    historicalNanoAiu: nanoCredits,
    historicalCycles: z.number().int().min(0).max(10),
    cycleBaseline: z
      .strictObject({
        excludedHistoricalCycles: z.number().int().min(1).max(10),
        configurationRevision: z.number().int().positive(),
        inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
        originalRecordDigest: z.string().regex(/^[a-f0-9]{64}$/),
        reason: z.string().trim().min(1).max(2000),
        at: z.iso.datetime(),
      })
      .optional(),
    historicalLast: z
      .strictObject({
        branch: z.string().min(1),
        stage: z.string().min(1),
      })
      .optional(),
    cycles: z
      .array(
        z.strictObject({
          branch: z.string().min(1),
          invocation: z.string().min(1),
          kind: z.literal("pr-followup").optional(),
        }),
      )
      .max(10),
    invocations: z
      .array(
        z.strictObject({
          invocation: z.string().min(1),
          requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
          stage: z.string().min(1),
          branch: z.string().min(1),
          cycle: z.number().int().min(1).max(10),
          allowanceCredits: z.number().int().min(30).optional(),
          state: z.enum(["reserved", "settled", "quarantined"]),
          usage: issueUsageSchema.optional(),
          quarantine: z
            .strictObject({
              evidenceDigest: z.string().regex(/^[a-f0-9]{64}$/),
              reason: z.string().trim().min(1).max(2000),
              at: z.iso.datetime(),
            })
            .optional(),
        }),
      )
      .max(1000),
  })
  .refine(
    (record) =>
      (!record.cycleBaseline ||
        record.cycleBaseline.excludedHistoricalCycles <=
          record.historicalCycles) &&
      (record.creditEnforcement === "none" ||
        (record.allowanceDigest !== undefined &&
          record.limitNanoAiu !== undefined)) &&
      record.invocations.every(
        (entry) =>
          entry.state !== "quarantined" ||
          (entry.stage === "plan" &&
            entry.usage?.state === "unknown" &&
            !!entry.quarantine),
      ),
    "Credit-enforced records require the exact verified allowance and limit",
  );
export type IssueLimitsRecord = z.infer<typeof issueLimitsRecordSchema>;
export const issueLimitsKey = (namespace: string, issue: string) =>
  `native-issue-limits/${digest([namespace, issue])}`;

/** Unknown history or billing is a subtotal, never an available balance. */
export function summarizeIssueLimits(record: IssueLimitsRecord) {
  let knownSpentNanoAiu = record.historicalUsageKnown
    ? record.historicalNanoAiu
    : 0;
  let diagnostic = record.historicalUsageKnown
    ? ""
    : "Historical issue AI-credit usage and cycle count are unknown; audited accounting is required";
  for (const invocation of record.invocations) {
    if (
      invocation.state === "settled" &&
      invocation.usage?.state === "complete" &&
      invocation.usage.totalNanoAiu !== undefined
    )
      knownSpentNanoAiu += invocation.usage.totalNanoAiu;
    else if (invocation.state === "quarantined")
      diagnostic ||=
        "Quarantined read-only plan usage remains unknown; this is only a known subtotal";
    else
      diagnostic ||=
        "Issue invocation usage is unknown or still reserved; no further inference";
    nanoCredits.parse(knownSpentNanoAiu);
  }
  return {
    knownSpentNanoAiu,
    spentNanoAiu: diagnostic ? undefined : knownSpentNanoAiu,
    remainingNanoAiu:
      diagnostic || record.creditEnforcement === "none"
        ? undefined
        : record.limitNanoAiu === undefined
          ? undefined
          : Math.max(0, record.limitNanoAiu - knownSpentNanoAiu),
    cyclesUsed: record.historicalUsageKnown
      ? record.historicalCycles -
        (record.cycleBaseline?.excludedHistoricalCycles ?? 0) +
        record.cycles.length
      : undefined,
    diagnostic,
  };
}

/** Issue identity is the provider destination, never a proposal/configuration/source alias. */
export function nativeIssueIdentity(
  hub: OrchestrationProject["hub"],
  itemId: string,
) {
  return JSON.stringify(
    hub.kind === "github"
      ? ["github.com", hub.repository.toLowerCase(), itemId]
      : [
          "azure-devops",
          hub.organization.toLowerCase(),
          hub.project.toLowerCase(),
          itemId,
        ],
  );
}

export function createIssueLimits(options: {
  store: OrchestrationIntakeStore;
  namespace: string;
  issue: string;
  policy: IssueLimitsPolicy;
  /** Existing execution requires audited historical usage, never an assumed zero. */
  historicalWork: boolean;
}) {
  const policy = issueLimitsPolicySchema.parse(options.policy);
  const key = issueLimitsKey(options.namespace, options.issue);
  const load = () => {
    const stored = options.store.read(key);
    return {
      version: stored.version,
      record:
        stored.value == null
          ? undefined
          : issueLimitsRecordSchema.parse(stored.value),
    };
  };
  const write = (version: number, record: IssueLimitsRecord, kind: string) => {
    issueLimitsRecordSchema.parse(record);
    if (
      !options.store.compareAndSwap(key, version, structuredClone(record), {
        kind,
        at: new Date().toISOString(),
      })
    )
      throw new Error("Per-issue limits ownership/reservation conflict");
  };
  const spent = (record: IssueLimitsRecord) => {
    const summary = summarizeIssueLimits(record);
    if (summary.spentNanoAiu === undefined) {
      if (
        policy.creditEnforcement === "none" &&
        record.historicalUsageKnown &&
        record.invocations.every(
          (entry) =>
            (entry.state === "settled" && entry.usage?.state === "complete") ||
            (entry.state === "quarantined" &&
              entry.stage === "plan" &&
              entry.usage?.state === "unknown" &&
              !!entry.quarantine),
        )
      )
        return summary.knownSpentNanoAiu;
      throw new Error(summary.diagnostic);
    }
    return summary.spentNanoAiu;
  };
  return {
    key,
    status: () => load().record,
    quarantineInterruptedPlan(
      request: unknown,
      evidence: { evidenceDigest: string; reason: string; usage: IssueUsage },
    ) {
      const binding = z
        .object({ stage: z.string(), invocation: z.string().min(1) })
        .parse(request);
      if (policy.creditEnforcement !== "none" || binding.stage !== "plan")
        throw new Error(
          "Only an uncapped interrupted read-only plan can be quarantined",
        );
      const usage = issueUsageSchema.parse(evidence.usage);
      if (usage.state !== "unknown" || usage.totalNanoAiu !== undefined)
        throw new Error(
          "Quarantine must preserve unknown billing, never synthetic zero",
        );
      const { version, record } = load();
      const entry = record?.invocations.find(
        (v) => v.invocation === binding.invocation,
      );
      if (!record || !entry || entry.requestDigest !== digest(request))
        throw new Error("Quarantine requires the exact reserved request");
      if (entry.state === "quarantined") {
        if (
          entry.quarantine?.evidenceDigest !== evidence.evidenceDigest ||
          entry.quarantine.reason !== evidence.reason ||
          digest(entry.usage) !== digest(usage)
        )
          throw new Error("Quarantine evidence changed");
        return;
      }
      if (entry.state !== "reserved")
        throw new Error("Completed accounting cannot be quarantined");
      entry.state = "quarantined";
      entry.usage = usage;
      entry.quarantine = {
        evidenceDigest: evidence.evidenceDigest,
        reason: evidence.reason,
        at: new Date().toISOString(),
      };
      write(version, record, "issue-interrupted-plan-quarantined");
    },
    /** Host work such as conflict resolution consumes the same issue cycles, not fake model usage. */
    reserveFollowupCycle(operation: string, branch: string) {
      if (!operation.trim() || !branch.trim())
        throw new Error("Exact post-publication operation and branch required");
      const { version, record } = load();
      if (
        !record ||
        record.issue !== options.issue ||
        record.account !== policy.account
      )
        throw new Error(
          "Existing exact issue accounting required for PR follow-up",
        );
      spent(record);
      const existing = record.cycles.find(
        (entry) => entry.invocation === operation,
      );
      if (existing) {
        if (existing.branch !== branch)
          throw new Error("Follow-up cycle branch changed");
        return summarizeIssueLimits(record).cyclesUsed!;
      }
      if (summarizeIssueLimits(record).cyclesUsed! >= policy.maxCycles)
        throw new Error("Issue plan/implement/review cycle limit reached (10)");
      record.cycles.push({
        branch,
        invocation: operation,
        kind: "pr-followup",
      });
      write(version, record, "issue-pr-followup-cycle-reserved");
      return summarizeIssueLimits(record).cyclesUsed!;
    },
    reserve(
      request: OrchestrationWorkerRequest,
      sessionCreditLimit?: number,
    ): number | undefined {
      const capped = policy.creditEnforcement !== "none";
      if (capped && !policy.monthlyAllowance)
        throw new Error(
          "Verified monthly account AI-credit allowance is required",
        );
      if (
        capped &&
        Date.parse(policy.monthlyAllowance!.verifiedAt) > Date.now()
      )
        throw new Error("Monthly allowance evidence is from the future");
      if (capped && !policy.acceptResponseOvershoot)
        throw new Error(
          "The native Copilot print runtime has only a response-level soft cap and no verified bound on all in-flight billed work; it cannot enforce the requested hard cumulative credit ceiling. No inference was launched",
        );
      const requested =
        sessionCreditLimit === undefined
          ? undefined
          : copilotExecutionControlsSchema.shape.maxAiCredits.parse(
              sessionCreditLimit,
            );
      const { version, record: previous } = load();
      const record: IssueLimitsRecord = previous ?? {
        schemaVersion: 1,
        issue: options.issue,
        account: policy.account,
        ...(capped
          ? {
              allowanceDigest: digest(policy.monthlyAllowance),
              limitNanoAiu: policy.monthlyAllowance!.credits * 100_000_000,
            }
          : { creditEnforcement: "none" as const }),
        historicalUsageKnown: !options.historicalWork,
        historicalNanoAiu: 0,
        historicalCycles: 0,
        cycles: [],
        invocations: [],
      };
      if (!previous) write(version, record, "issue-limits-created");
      if (
        record.issue !== options.issue ||
        record.account !== policy.account ||
        (capped &&
          (record.allowanceDigest !== digest(policy.monthlyAllowance) ||
            record.limitNanoAiu !==
              policy.monthlyAllowance!.credits * 100_000_000))
      )
        throw new Error(
          "Per-issue allowance/account changed; retained spending and cycles cannot reset",
        );
      if (
        record.invocations.some(
          (entry) => entry.invocation === request.invocation,
        )
      )
        throw new Error("Issue invocation was already reserved; no replay");
      const total = spent(record);
      const remaining = capped
        ? Math.floor((record.limitNanoAiu! - total) / 1e9)
        : undefined;
      if (remaining !== undefined && remaining < 30)
        throw new Error(
          "Issue credit budget exhausted or below Copilot's 30-credit minimum",
        );
      const allowanceCredits =
        remaining === undefined
          ? requested
          : Math.min(requested ?? remaining, remaining);
      const last = record.invocations.at(-1) ?? record.historicalLast;
      if (request.stage === "fix" && last?.stage === "review")
        throw new Error(
          "A fresh scoped repair plan is required before another implementation cycle",
        );
      const currentCycle = summarizeIssueLimits(record).cyclesUsed!;
      const prepaidFollowup =
        record.cycles.at(-1)?.kind === "pr-followup" &&
        record.cycles.at(-1)?.branch === request.task.branch &&
        !record.invocations.some((entry) => entry.cycle === currentCycle);
      const startsCycle =
        !prepaidFollowup &&
        (!last ||
          (!!record.cycleBaseline && record.cycles.length === 0) ||
          last.branch !== request.task.branch ||
          (["specify", "plan"].includes(request.stage) &&
            last?.stage === "review"));
      if (startsCycle) {
        if (summarizeIssueLimits(record).cyclesUsed! >= policy.maxCycles)
          throw new Error(
            "Issue plan/implement/review cycle limit reached (10)",
          );
        record.cycles.push({
          branch: request.task.branch,
          invocation: request.invocation,
        });
      }
      record.invocations.push({
        invocation: request.invocation,
        requestDigest: digest(request),
        stage: request.stage,
        branch: request.task.branch,
        cycle: summarizeIssueLimits(record).cyclesUsed!,
        ...(allowanceCredits === undefined ? {} : { allowanceCredits }),
        state: "reserved",
      });
      record.creditEnforcement =
        policy.creditEnforcement ?? "monthly-allowance";
      write(
        previous ? version : version + 1,
        record,
        "issue-inference-reserved",
      );
      return allowanceCredits;
    },
    settle(request: OrchestrationWorkerRequest, observation: IssueUsage) {
      const usage = issueUsageSchema.parse(observation);
      const { version, record } = load();
      const entry = record?.invocations.find(
        (entry) => entry.invocation === request.invocation,
      );
      if (!record || !entry || entry.requestDigest !== digest(request))
        throw new Error("Issue usage lacks the exact reserved request");
      if (entry.state === "quarantined")
        throw new Error(
          "Quarantined invocation is non-replayable; explicit billing reconciliation required",
        );
      if (entry.state === "settled") {
        if (digest(entry.usage) !== digest(usage))
          throw new Error("Issue usage evidence changed");
        return;
      }
      if (
        usage.sessionId &&
        record.invocations.some(
          (other) =>
            other !== entry && other.usage?.sessionId === usage.sessionId,
        )
      )
        throw new Error(
          "Issue session usage was already charged to another invocation",
        );
      entry.state = "settled";
      entry.usage = usage;
      write(version, record, "issue-usage-recorded");
    },
  };
}
