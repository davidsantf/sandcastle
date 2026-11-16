import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createIssueLimits,
  nativeIssueIdentity,
  summarizeIssueLimits,
  issueLimitsKey,
  type IssueLimitsPolicy,
} from "./OrchestrationIssueLimits.js";
import { intakeTestStore } from "./OrchestrationProposal.test.js";
import {
  digest,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";

const policy: IssueLimitsPolicy = {
  account: "approved-account",
  monthlyAllowance: {
    credits: 1_000_000,
    evidence: "Account UI: monthly AI credits",
    verifiedAt: "2026-01-01T00:00:00Z",
  },
  acceptResponseOvershoot: true,
  maxCycles: 10,
};
const request = (
  stage: OrchestrationWorkerRequest["stage"] = "plan",
  branch = "issue/306",
): OrchestrationWorkerRequest => ({
  stage,
  invocation: randomUUID(),
  intent: digest(randomUUID()),
  project: { id: "project", repositoryRoot: process.cwd() },
  task: {
    id: "task",
    projectId: "project",
    title: "title",
    brief: "brief",
    branch,
    baseBranch: "main",
    scopes: ["src"],
    labels: [],
    dependsOn: [],
    requiresContracts: [],
    providesContracts: [],
    acceptance: [],
  },
  artifacts: {},
  contracts: {},
  failures: [],
});
const usage = (credits: number) => ({
  state: "complete" as const,
  sessionId: randomUUID(),
  sessionDigest: digest(randomUUID()),
  totalNanoAiu: Math.round(credits * 1e9),
});
const setup = (
  overrides: Partial<Parameters<typeof createIssueLimits>[0]> = {},
) => {
  const options = {
    store: intakeTestStore(),
    namespace: "workspace",
    issue: "provider/repository/306",
    policy,
    historicalWork: false,
    ...overrides,
  };
  return { options, limits: createIssueLimits(options) };
};

describe("durable cumulative issue limits", () => {
  const cycleOnly: IssueLimitsPolicy = {
    account: policy.account,
    creditEnforcement: "none",
    acceptResponseOvershoot: false,
    maxCycles: 10,
  };
  it("preserves quarantined read-only usage as unknown across restart while allowing a new uncapped cycle, never replay", () => {
    const { options, limits } = setup({ policy: cycleOnly });
    const interrupted = request();
    limits.reserve(interrupted);
    const evidence = {
      evidenceDigest: digest("host-verified interrupted read-only session"),
      reason: "Owned process exited; no complete usage or receipt.",
      usage: {
        state: "unknown" as const,
        sessionId: randomUUID(),
        sessionDigest: digest("incomplete native session"),
      },
    };
    limits.quarantineInterruptedPlan(interrupted, evidence);
    const retained = structuredClone(limits.status()!);
    const reopened = createIssueLimits(options);
    reopened.quarantineInterruptedPlan(interrupted, evidence);
    expect(reopened.status()).toEqual(retained);
    expect(summarizeIssueLimits(retained)).toMatchObject({
      knownSpentNanoAiu: 0,
      spentNanoAiu: undefined,
      cyclesUsed: 1,
    });
    expect(retained.invocations[0]).toMatchObject({
      state: "quarantined",
      usage: { state: "unknown" },
    });
    expect(retained.invocations[0]!.usage?.totalNanoAiu).toBeUndefined();
    expect(() => reopened.reserve(interrupted)).toThrow("no replay");
    expect(() => reopened.settle(interrupted, usage(0))).toThrow(
      "non-replayable",
    );
    expect(() =>
      reopened.quarantineInterruptedPlan(interrupted, {
        ...evidence,
        evidenceDigest: digest("changed"),
      }),
    ).toThrow("evidence changed");
    expect(
      reopened.reserveFollowupCycle(
        "fresh-reviewed-candidate",
        interrupted.task.branch,
      ),
    ).toBe(2);
    const review = request("review", interrupted.task.branch);
    reopened.reserve(review);
    expect(() => createIssueLimits(options).reserve(request("plan"))).toThrow();
    reopened.settle(review, usage(7));
    expect(summarizeIssueLimits(reopened.status()!)).toMatchObject({
      knownSpentNanoAiu: 7e9,
      spentNanoAiu: undefined,
      cyclesUsed: 2,
    });
    for (let n = 3; n <= 10; n++)
      reopened.reserveFollowupCycle(`bounded-${n}`, interrupted.task.branch);
    expect(() =>
      reopened.reserveFollowupCycle("eleventh", interrupted.task.branch),
    ).toThrow("cycle limit");
  });
  it("does not quarantine capped, mutable or synthetically zero-billed work", () => {
    const capped = setup();
    const plan = request();
    capped.limits.reserve(plan);
    const evidence = {
      evidenceDigest: digest("proof"),
      reason: "proof",
      usage: { state: "unknown" as const },
    };
    expect(() =>
      capped.limits.quarantineInterruptedPlan(plan, evidence),
    ).toThrow("uncapped");
    const { limits } = setup({ policy: cycleOnly });
    const mutable = request("fix");
    limits.reserve(mutable);
    expect(() => limits.quarantineInterruptedPlan(mutable, evidence)).toThrow(
      "read-only",
    );
    const fresh = setup({ policy: cycleOnly });
    const readOnly = request();
    fresh.limits.reserve(readOnly);
    expect(() =>
      fresh.limits.quarantineInterruptedPlan(readOnly, {
        ...evidence,
        usage: { state: "unknown", totalNanoAiu: 0 },
      }),
    ).toThrow("synthetic zero");
  });
  it("charges restart-idempotent host PR repairs to the original issue cycle ledger without inventing billed sessions", () => {
    const { options, limits } = setup({ policy: cycleOnly });
    const first = request();
    limits.reserve(first);
    limits.settle(first, usage(12));
    const previous = structuredClone(limits.status()!);
    expect(
      limits.reserveFollowupCycle("pr-conflict/1", first.task.branch),
    ).toBe(2);
    const reopened = createIssueLimits(options);
    expect(
      reopened.reserveFollowupCycle("pr-conflict/1", first.task.branch),
    ).toBe(2);
    expect(reopened.status()!.invocations).toEqual(previous.invocations);
    expect(summarizeIssueLimits(reopened.status()!).spentNanoAiu).toBe(12e9);
    const plan = request("plan", first.task.branch);
    reopened.reserve(plan);
    reopened.settle(plan, usage(0));
    expect(summarizeIssueLimits(reopened.status()!).cyclesUsed).toBe(2);
    const reviewer = request("review", first.task.branch);
    reopened.reserve(reviewer);
    reopened.settle(reviewer, usage(3));
    expect(summarizeIssueLimits(reopened.status()!).cyclesUsed).toBe(2);
    expect(() =>
      reopened.reserveFollowupCycle("pr-conflict/1", "other"),
    ).toThrow("branch changed");
    for (let n = 2; n <= 9; n++)
      reopened.reserveFollowupCycle(`feedback/${n}`, first.task.branch);
    expect(() =>
      reopened.reserveFollowupCycle("eleventh", first.task.branch),
    ).toThrow("cycle limit");
    expect(summarizeIssueLimits(reopened.status()!).cyclesUsed).toBe(10);
  });
  it("refuses a host follow-up with outstanding or unknown original model usage, and loses a concurrent CAS safely", () => {
    const { options, limits } = setup({ policy: cycleOnly });
    const initial = request();
    limits.reserve(initial);
    expect(() =>
      limits.reserveFollowupCycle("conflict", initial.task.branch),
    ).toThrow("unknown or still reserved");
    limits.settle(initial, usage(1));
    const contested = createIssueLimits({
      ...options,
      store: {
        ...options.store,
        read: options.store.read,
        compareAndSwap: () => false,
      },
    });
    expect(() =>
      contested.reserveFollowupCycle("conflict", initial.task.branch),
    ).toThrow("ownership/reservation conflict");
    expect(limits.status()!.cycles).toHaveLength(1);
    limits.reserveFollowupCycle("conflict", initial.task.branch);
    expect(limits.status()!.cycles).toHaveLength(2);
  });
  it("removes financial enforcement without resetting six audited cycles or charged history", () => {
    const store = intakeTestStore();
    const { options, limits: old } = setup({ store });
    const seed = request();
    old.reserve(seed);
    const retained = {
      ...old.status()!,
      historicalUsageKnown: true,
      historicalNanoAiu: 130_168_916_000,
      historicalCycles: 6,
      historicalLast: { branch: "old-proposal", stage: "implement" },
      cycles: [],
      invocations: [],
    };
    const key = issueLimitsKey(options.namespace, options.issue);
    const version = store.read(key).version;
    store.compareAndSwap(key, version, retained, {
      kind: "audited-history",
      at: new Date().toISOString(),
    });
    const nextOptions = { ...options, policy: cycleOnly, historicalWork: true };
    for (let cycle = 7; cycle <= 10; cycle++) {
      for (const stage of ["plan", "implement", "review"] as const) {
        const limits = createIssueLimits(nextOptions);
        const next = request(stage, `cycle-${cycle}`);
        expect(limits.reserve(next)).toBeUndefined();
        expect(
          limits.status()!.invocations.at(-1)!.allowanceCredits,
        ).toBeUndefined();
        limits.settle(next, usage(100_001));
      }
    }
    const limits = createIssueLimits(nextOptions);
    expect(() => limits.reserve(request("plan", "eleventh"))).toThrow(
      "cycle limit",
    );
    expect(limits.status()!).toMatchObject({
      historicalNanoAiu: retained.historicalNanoAiu,
      historicalCycles: 6,
      allowanceDigest: retained.allowanceDigest,
      limitNanoAiu: retained.limitNanoAiu,
      creditEnforcement: "none",
    });
    expect(summarizeIssueLimits(limits.status()!)).toMatchObject({
      spentNanoAiu: 130_168_916_000 + 12 * 100_001 * 1e9,
      remainingNanoAiu: undefined,
      cyclesUsed: 10,
    });
  });
  it("keeps atomic ownership, unknown billing and no-replay guards without a financial cap", () => {
    const { options, limits } = setup({ policy: cycleOnly });
    const first = request();
    expect(limits.reserve(first)).toBeUndefined();
    expect(limits.status()!.limitNanoAiu).toBeUndefined();
    const resumed = createIssueLimits(options);
    expect(() => resumed.reserve(request())).toThrow("still reserved");
    resumed.settle(first, {
      state: "unknown",
      diagnostic: "Unsettled native session",
    });
    expect(() => createIssueLimits(options).reserve(request())).toThrow(
      "usage is unknown",
    );
    expect(() => resumed.reserve(first)).toThrow("no replay");
  });
  it("preserves a separately configured session ceiling in cycle-only policy", () => {
    const { limits } = setup({ policy: cycleOnly });
    expect(limits.reserve(request(), 30)).toBe(30);
  });
  it("reports known spending as a subtotal, not an available balance, while history or a reservation is unresolved", () => {
    const historical = setup({ historicalWork: true }).limits;
    expect(() => historical.reserve(request())).toThrow("Historical");
    expect(summarizeIssueLimits(historical.status()!)).toMatchObject({
      knownSpentNanoAiu: 0,
      spentNanoAiu: undefined,
      remainingNanoAiu: undefined,
      cyclesUsed: undefined,
    });
    const { limits } = setup();
    const plan = request();
    limits.reserve(plan);
    limits.settle(plan, usage(12.5));
    limits.reserve(request("implement"));
    expect(summarizeIssueLimits(limits.status()!)).toMatchObject({
      knownSpentNanoAiu: 12_500_000_000,
      spentNanoAiu: undefined,
      remainingNanoAiu: undefined,
      cyclesUsed: 1,
      diagnostic: expect.stringContaining("still reserved"),
    });
  });
  it("uses ten percent of verified allowance, retains exact overshoot and spending across reconstruction", () => {
    const { options, limits } = setup();
    const plan = request();
    expect(limits.reserve(plan)).toBe(100_000);
    limits.settle(plan, usage(30.20648));
    const implement = request("implement");
    const resumed = createIssueLimits(options);
    expect(resumed.reserve(implement)).toBe(99_969);
    resumed.settle(implement, usage(99_950));
    expect(() => resumed.reserve(request("review"))).toThrow(
      "30-credit minimum",
    );
    expect(resumed.status()!.cycles).toHaveLength(1);
  });
  it.each([
    [{ monthlyAllowance: undefined }, "Verified monthly"],
    [{ acceptResponseOvershoot: false }, "soft cap"],
  ] as const)(
    "requires allowance evidence and refuses unsupported hard-cap enforcement",
    (patch, message) => {
      const { limits } = setup({ policy: { ...policy, ...patch } });
      expect(() => limits.reserve(request())).toThrow(message);
      expect(limits.status()).toBeUndefined();
    },
  );
  it("never inflates a configured session ceiling and retains the actual ceiling across reconstruction", () => {
    const { options, limits } = setup({
      policy: {
        ...policy,
        monthlyAllowance: { ...policy.monthlyAllowance!, credits: 1000 },
      },
    });
    const plan = request();
    expect(limits.reserve(plan, 30)).toBe(30);
    expect(limits.status()!.invocations[0]!.allowanceCredits).toBe(30);
    limits.settle(plan, usage(30.20648));
    const resumed = createIssueLimits(options);
    const implementation = request("implement");
    expect(resumed.reserve(implementation, 80)).toBe(69);
    expect(resumed.status()!.invocations[1]!.allowanceCredits).toBe(69);
    resumed.settle(implementation, usage(69));
    const exhausted = createIssueLimits(options);
    expect(() => exhausted.reserve(request("review"), 30)).toThrow(
      "30-credit minimum",
    );
    expect(summarizeIssueLimits(exhausted.status()!).spentNanoAiu).toBe(
      99_206_480_000,
    );
  });
  it.each([29, 30.5, NaN, Infinity, 9_000_001])(
    "refuses invalid session ceilings before creating a reservation: %s",
    (ceiling) => {
      const { limits } = setup();
      expect(() => limits.reserve(request(), ceiling)).toThrow();
      expect(limits.status()).toBeUndefined();
    },
  );
  it("blocks on missing history, unknown usage, concurrent launch and replay rather than assuming zero", () => {
    const { limits: legacy } = setup({ historicalWork: true });
    expect(() => legacy.reserve(request())).toThrow("Historical");
    const { options, limits } = setup();
    const first = request();
    limits.reserve(first, 30);
    const concurrent = createIssueLimits(options);
    expect(() => concurrent.reserve(request(), 30)).toThrow("still reserved");
    limits.settle(first, { state: "unknown", diagnostic: "Partial billing" });
    const restarted = createIssueLimits(options);
    expect(() => restarted.reserve(request(), 30)).toThrow("usage is unknown");
    expect(() => restarted.reserve(first, 30)).toThrow("no replay");
    expect(restarted.status()!.invocations).toHaveLength(1);
  });
  it("admits only one configured-ceiling reservation when two hosts race on the same ledger version", () => {
    const backing = intakeTestStore();
    let compete: (() => void) | undefined;
    const store = {
      ...backing,
      read(key: string) {
        const snapshot = backing.read(key);
        const contender = compete;
        compete = undefined;
        contender?.();
        return snapshot;
      },
    };
    const { options, limits } = setup({ store });
    const first = request();
    limits.reserve(first, 30);
    limits.settle(first, usage(1));
    const competingRequest = request("implement");
    const concurrent = createIssueLimits(options);
    compete = () => {
      expect(concurrent.reserve(competingRequest, 30)).toBe(30);
    };
    const losingRequest = request("implement");
    expect(() => limits.reserve(losingRequest, 30)).toThrow(
      "ownership/reservation conflict",
    );
    expect(
      limits.status()!.invocations.map((entry) => entry.invocation),
    ).toEqual([first.invocation, competingRequest.invocation]);
    expect(() => limits.reserve(losingRequest, 30)).toThrow("still reserved");
    concurrent.settle(competingRequest, usage(2));
    expect(createIssueLimits(options).reserve(losingRequest, 30)).toBe(30);
  });
  it("never resets the ten full-cycle budget on a different proposal branch or reconstructed host", () => {
    const { options } = setup();
    for (let cycle = 0; cycle < 10; cycle++) {
      for (const stage of ["plan", "implement", "review"] as const) {
        const limits = createIssueLimits(options);
        const next = request(stage, `proposal-${cycle}`);
        limits.reserve(next);
        limits.settle(next, usage(1));
      }
    }
    const limits = createIssueLimits(options);
    expect(limits.status()!.cycles).toHaveLength(10);
    expect(() => limits.reserve(request("plan", "another-config"))).toThrow(
      "cycle limit",
    );
  });
  it("counts a new repair plan after review as a new cycle on the same branch", () => {
    const { limits } = setup();
    for (const stage of [
      "plan",
      "implement",
      "review",
      "plan",
      "fix",
      "review",
    ] as const) {
      const next = request(stage);
      limits.reserve(next);
      limits.settle(next, usage(1));
    }
    expect(limits.status()!.cycles).toHaveLength(2);
  });
  it("deduplicates settled evidence and rejects changed or cross-invocation evidence", () => {
    const { limits } = setup();
    const first = request();
    limits.reserve(first);
    const evidence = usage(10);
    limits.settle(first, evidence);
    limits.settle(first, evidence);
    expect(() =>
      limits.settle(first, { ...evidence, totalNanoAiu: 0 }),
    ).toThrow("changed");
    const second = request("implement");
    limits.reserve(second);
    expect(() => limits.settle(second, evidence)).toThrow("already charged");
  });
  it("keeps repository issue identities independent of source aliases", () => {
    expect(
      nativeIssueIdentity({ kind: "github", repository: "Org/Repo" }, "306"),
    ).toBe(
      nativeIssueIdentity({ kind: "github", repository: "org/repo" }, "306"),
    );
    expect(
      nativeIssueIdentity(
        { kind: "ado", organization: "org", project: "p", repository: "r" },
        "306",
      ),
    ).not.toBe(
      nativeIssueIdentity({ kind: "github", repository: "org/repo" }, "306"),
    );
    expect(
      nativeIssueIdentity(
        {
          kind: "ado",
          organization: "Org",
          project: "Project",
          repository: "first",
        },
        "306",
      ),
    ).toBe(
      nativeIssueIdentity(
        {
          kind: "ado",
          organization: "org",
          project: "project",
          repository: "second",
        },
        "306",
      ),
    );
  });
});
