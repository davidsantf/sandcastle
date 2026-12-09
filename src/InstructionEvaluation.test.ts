import { describe, expect, it } from "vitest";
import { digest } from "./MultiProjectProtocol.js";
import {
  admitEvaluationAttempt,
  createInstructionEvaluation,
  evaluationDevelopmentView,
  freezeEvaluationCandidate,
  settleEvaluationAttempt,
  summarizeInstructionEvaluation,
} from "./InstructionEvaluation.js";

const kinds = [
  "planning",
  "repair",
  "comment",
  "conflict",
  "negative-scope",
  "negative-routing",
] as const;
const manifest = () => ({
  schemaVersion: 1,
  provider: "github",
  model: "fixture-model",
  tools: ["read_file"],
  requirementsDigest: digest("requirements"),
  evaluatorDigest: digest("evaluator"),
  fixtureRevision: digest("fixture-revision"),
  ordering: "task-repetition-control-candidate",
  tasks: kinds.map((kind, index) => ({
    id: `case-${index}`,
    kind,
    inputDigest: digest(`private-input-${index}`),
    labelDigest: digest(`private-label-${index}`),
  })),
  variants: [
    { id: "control", promptDigest: digest("control") },
    { id: "candidate", promptDigest: digest("candidate") },
  ],
});
const injected = {
  kind: "injected",
  fixtureDigest: digest("transport-fixture"),
};
const unknownUsage = {
  state: "unknown",
  diagnostic: "Fixture has no native usage",
};
const completed = (grade: "pass" | "fail" | "not_assessed" = "pass") => ({
  state: "completed",
  outputDigest: digest("private-output"),
  grading:
    grade === "not_assessed"
      ? { state: grade }
      : { state: grade, evidenceDigest: digest("host-assertions") },
  usage: unknownUsage,
});
type State = ReturnType<typeof createInstructionEvaluation>;
const binding = (state: State, index: number) => ({
  manifestDigest: state.manifestDigest,
  attemptId: state.attempts[index]!.id,
});
function settleSlot(
  state: State,
  index: number,
  result: unknown = completed(),
) {
  const identity = binding(state, index);
  return settleEvaluationAttempt(
    admitEvaluationAttempt(state, identity, injected),
    identity,
    result,
  );
}
function developmentAccounted() {
  let state = createInstructionEvaluation(manifest());
  for (let index = 0; index < 24; index++) state = settleSlot(state, index);
  return state;
}

describe("Q1 deterministic evaluation accounting", () => {
  it("predeclares all 36 attempts before any admission, preserving unknown usage", () => {
    const state = createInstructionEvaluation(manifest());
    expect(summarizeInstructionEvaluation(state)).toEqual({
      scheduled: 36,
      admitted: 0,
      execution: {
        scheduled: 36,
        admitted: 0,
        completed: 0,
        error: 0,
        unresolved: 0,
      },
      grades: { pass: 0, fail: 0, not_assessed: 36 },
      provenance: { injected: 0, native: 0 },
      usage: { knownAttempts: 0, unknownAttempts: 36, knownNanoAiu: 0 },
    });
    expect(new Set(state.attempts.map((attempt) => attempt.id)).size).toBe(36);
    expect(Object.isFrozen(state.manifest.tasks)).toBe(true);
    expect(Object.isFrozen(state.attempts[0]?.execution)).toBe(true);
    expect(() =>
      Reflect.set(state.manifest.tasks[0]!, "id", "replacement"),
    ).not.toThrow();
    expect(state.manifest.tasks[0]?.id).toBe("case-0");
  });

  it.each(["missing task", "duplicate ID", "wrong task partition"] as const)(
    "rejects a schedule with %s",
    (condition) => {
      const input = manifest();
      if (condition === "missing task") input.tasks.pop();
      if (condition === "duplicate ID") input.tasks[1]!.id = input.tasks[0]!.id;
      if (condition === "wrong task partition")
        input.tasks[5]!.kind = "planning";
      expect(() => createInstructionEvaluation(input)).toThrow();
    },
  );

  it("normalizes object key order but binds changed provider/model/tools/prompts", () => {
    const input = manifest();
    const state = createInstructionEvaluation(input);
    const reordered = Object.fromEntries(Object.entries(input).reverse());
    expect(createInstructionEvaluation(reordered).manifestDigest).toBe(
      state.manifestDigest,
    );
    for (const changed of [
      { ...input, provider: "ado" },
      { ...input, model: "different-model" },
      { ...input, tools: ["write_file"] },
      { ...input, requirementsDigest: digest("new-requirements") },
      { ...input, evaluatorDigest: digest("new-evaluator") },
      { ...input, fixtureRevision: digest("new-fixtures") },
      {
        ...input,
        variants: [
          input.variants[0],
          { id: "candidate", promptDigest: digest("changed") },
        ],
      },
    ]) {
      expect(createInstructionEvaluation(changed).manifestDigest).not.toBe(
        state.manifestDigest,
      );
    }
  });

  it("binds task inputs/labels and rejects variant or task-order replacement", () => {
    const input = manifest();
    const original = createInstructionEvaluation(input);
    for (const field of ["inputDigest", "labelDigest"] as const) {
      const changed = manifest();
      changed.tasks[0]![field] = digest("changed-task-material");
      expect(createInstructionEvaluation(changed).manifestDigest).not.toBe(
        original.manifestDigest,
      );
    }
    expect(() =>
      createInstructionEvaluation({
        ...input,
        tasks: [...input.tasks].reverse(),
      }),
    ).toThrow();
    expect(() =>
      createInstructionEvaluation({
        ...input,
        variants: [...input.variants].reverse(),
      }),
    ).toThrow();
    expect(() =>
      createInstructionEvaluation({
        ...input,
        tools: ["read_file", "read_file"],
      }),
    ).toThrow();
    expect(() =>
      createInstructionEvaluation({ ...input, ordering: "holdouts-first" }),
    ).toThrow();
  });

  it.each([
    "35",
    "37",
    "duplicate slot",
    "reordered slot",
    "slot identity",
    "manifest identity",
  ] as const)(
    "refuses %s retained records instead of repairing the denominator",
    (condition) => {
      const original = createInstructionEvaluation(manifest());
      const attempts = [...original.attempts];
      let candidate: unknown = { ...original, attempts };
      if (condition === "35") attempts.pop();
      if (condition === "37") attempts.push(attempts[0]!);
      if (condition === "duplicate slot") attempts[1] = attempts[0]!;
      if (condition === "reordered slot")
        [attempts[0], attempts[1]] = [attempts[1]!, attempts[0]!];
      if (condition === "slot identity")
        attempts[0] = { ...attempts[0]!, repetition: 2 };
      if (condition === "manifest identity")
        candidate = {
          ...original,
          manifest: { ...original.manifest, model: "changed" },
        };
      expect(() => summarizeInstructionEvaluation(candidate)).toThrow(/drift/);
    },
  );

  it("enforces ordered exact-once admission and binding without changing the prior snapshot", () => {
    const original = createInstructionEvaluation(manifest());
    const first = binding(original, 0);
    expect(() =>
      admitEvaluationAttempt(original, binding(original, 1), injected),
    ).toThrow(/next scheduled/);
    expect(() =>
      admitEvaluationAttempt(
        original,
        { ...first, manifestDigest: digest("other-run") },
        injected,
      ),
    ).toThrow(/next scheduled/);
    const admitted = admitEvaluationAttempt(original, first, injected);
    expect(() => admitEvaluationAttempt(admitted, first, injected)).toThrow(
      /exactly once/,
    );
    expect(original.attempts[0]?.execution.state).toBe("scheduled");
    expect(admitted.attempts[0]?.execution.state).toBe("admitted");
    expect(() => settleEvaluationAttempt(original, first, completed())).toThrow(
      /admitted/,
    );
    expect(() =>
      settleEvaluationAttempt(
        admitted,
        { ...first, manifestDigest: digest("other-run") },
        completed(),
      ),
    ).toThrow(/exact admitted/);
  });

  it("freezes only accounted development, then admits all twelve holdouts without retuning", () => {
    const original = createInstructionEvaluation(manifest());
    expect(() => freezeEvaluationCandidate(original)).toThrow(
      /development accounting/,
    );
    const development = developmentAccounted();
    expect(() =>
      admitEvaluationAttempt(development, binding(development, 24), injected),
    ).toThrow(/Holdout admission requires/);
    let frozen = freezeEvaluationCandidate(development);
    const freezeDigest = frozen.freezeDigest;
    expect(() => freezeEvaluationCandidate(frozen)).toThrow(/already frozen/);
    expect(() =>
      summarizeInstructionEvaluation({
        ...frozen,
        freezeDigest: digest("wrong-freeze"),
      }),
    ).toThrow(/Candidate freeze/);
    for (let index = 24; index < 36; index++) {
      frozen = settleSlot(frozen, index, completed("fail"));
      expect(frozen.freezeDigest).toBe(freezeDigest);
    }
    expect(summarizeInstructionEvaluation(frozen)).toMatchObject({
      scheduled: 36,
      admitted: 36,
      execution: {
        scheduled: 0,
        admitted: 0,
        completed: 36,
        error: 0,
        unresolved: 0,
      },
      grades: { pass: 24, fail: 12, not_assessed: 0 },
      provenance: { injected: 36, native: 0 },
      usage: { knownAttempts: 0, unknownAttempts: 36, knownNanoAiu: 0 },
    });
    expect(() =>
      admitEvaluationAttempt(frozen, binding(frozen, 35), injected),
    ).toThrow(/next scheduled/);
    const unbound = { ...frozen, freezeDigest: null };
    expect(() => summarizeInstructionEvaluation(unbound)).toThrow(
      /Holdout admission requires/,
    );
  });

  it("withholds every holdout result and kind from tuning before and after settlement", () => {
    let state = freezeEvaluationCandidate(developmentAccounted());
    const before = evaluationDevelopmentView(state);
    state = settleSlot(state, 24);
    const after = evaluationDevelopmentView(state);
    expect(after).toEqual(before);
    expect(after.development).toHaveLength(24);
    expect(after.holdouts).toHaveLength(2);
    expect(Object.keys(after.holdouts[0]!).sort()).toEqual([
      "id",
      "inputDigest",
      "labelDigest",
    ]);
    const serialized = JSON.stringify(after);
    expect(serialized).not.toContain("negative-scope");
    expect(serialized).not.toContain("private-input");
    expect(serialized).not.toContain("private-label");
    expect(serialized).not.toContain("private-output");
    expect(
      after.development.every(
        (attempt) => !after.holdouts.some((task) => task.id === attempt.taskId),
      ),
    ).toBe(true);
  });

  it("retains errors, timeouts, completed-fail and unassessed in the same denominator", () => {
    let state = createInstructionEvaluation(manifest());
    state = settleSlot(state, 0, {
      state: "error",
      diagnosticDigest: digest("failed"),
      usage: unknownUsage,
    });
    state = settleSlot(state, 1, {
      state: "unresolved",
      diagnosticDigest: digest("timeout"),
      usage: unknownUsage,
    });
    state = settleSlot(state, 2, completed("fail"));
    state = settleSlot(state, 3, completed("not_assessed"));
    expect(summarizeInstructionEvaluation(state)).toMatchObject({
      scheduled: 36,
      admitted: 4,
      execution: {
        scheduled: 32,
        admitted: 0,
        completed: 2,
        error: 1,
        unresolved: 1,
      },
      grades: { pass: 0, fail: 1, not_assessed: 35 },
      usage: { knownAttempts: 0, unknownAttempts: 36 },
    });
    for (const index of [0, 1, 2, 3]) {
      expect(() =>
        settleEvaluationAttempt(state, binding(state, index), completed()),
      ).toThrow(/terminal overwrite/);
      expect(() =>
        admitEvaluationAttempt(state, binding(state, index), injected),
      ).toThrow(/next scheduled/);
    }
    const admitted = admitEvaluationAttempt(state, binding(state, 4), injected);
    expect(() =>
      settleEvaluationAttempt(admitted, binding(state, 4), {
        state: "unresolved",
        diagnosticDigest: digest("timeout"),
        grading: { state: "pass" },
        usage: unknownUsage,
      }),
    ).toThrow();
  });

  it("does not turn unsupported native execution or missing native evidence into success", () => {
    const state = createInstructionEvaluation(manifest());
    for (const provenance of [
      {
        kind: "native",
        supported: false,
        capabilityEvidenceDigest: digest("unsupported-ado"),
      },
      { kind: "native", supported: true },
      { kind: "injected", fixtureDigest: digest("fixture"), supported: true },
    ]) {
      expect(() =>
        admitEvaluationAttempt(state, binding(state, 0), provenance),
      ).toThrow();
    }
    expect(summarizeInstructionEvaluation(state).execution.scheduled).toBe(36);
    // This is caller-supplied capability evidence, not a native execution probe.
    const admitted = admitEvaluationAttempt(state, binding(state, 0), {
      kind: "native",
      supported: true,
      capabilityEvidenceDigest: digest("captured-capability"),
    });
    expect(summarizeInstructionEvaluation(admitted)).toMatchObject({
      execution: { admitted: 1, completed: 0 },
      grades: { pass: 0, not_assessed: 36 },
      provenance: { injected: 0, native: 1 },
    });
  });

  it("deduplicates differently cased UUIDs before attributing session usage", () => {
    const usage = {
      state: "complete",
      sessionId: "13b2eeea-99d5-4c28-8837-96f1cbb76790",
      sessionDigest: digest("same-session-receipt"),
      totalNanoAiu: 17,
    };
    const settled = settleSlot(createInstructionEvaluation(manifest()), 0, {
      ...completed(),
      usage,
    });
    expect(() =>
      settleSlot(settled, 1, {
        ...completed(),
        usage: { ...usage, sessionId: usage.sessionId.toUpperCase() },
      }),
    ).toThrow(/already attributed/);
    expect(summarizeInstructionEvaluation(settled).usage).toMatchObject({
      knownAttempts: 1,
      knownNanoAiu: 17,
    });
  });

  it("requires complete session evidence for known zero and keeps unknown distinct", () => {
    const state = createInstructionEvaluation(manifest());
    expect(() =>
      settleSlot(state, 0, {
        ...completed(),
        usage: { state: "complete", totalNanoAiu: 0 },
      }),
    ).toThrow(/exact session evidence/);
    const known = (totalNanoAiu: number, session = 0) => ({
      state: "complete",
      sessionId: `13b2eeea-99d5-4c28-8837-96f1cbb7679${session}`,
      sessionDigest: digest(`exact-session-receipt-${session}`),
      totalNanoAiu,
    });
    let settled = settleSlot(state, 0, { ...completed(), usage: known(0) });
    expect(() =>
      settleSlot(settled, 1, { ...completed(), usage: known(17) }),
    ).toThrow(/already attributed/);
    settled = settleSlot(settled, 1, { ...completed(), usage: known(17, 1) });
    settled = settleSlot(settled, 2);
    expect(summarizeInstructionEvaluation(settled).usage).toEqual({
      knownAttempts: 2,
      unknownAttempts: 34,
      knownNanoAiu: 17,
    });
    const large = settleSlot(state, 0, {
      ...completed(),
      usage: known(Number.MAX_SAFE_INTEGER),
    });
    const overflow = settleSlot(large, 1, {
      ...completed(),
      usage: known(1, 1),
    });
    expect(() => summarizeInstructionEvaluation(overflow)).toThrow(/overflow/);
  });
});
