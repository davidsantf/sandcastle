import { z } from "zod";
import { digest } from "./MultiProjectProtocol.js";
import { issueUsageSchema } from "./OrchestrationIssueLimits.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().trim().min(1).max(200);
const kinds = [
  "planning",
  "repair",
  "comment",
  "conflict",
  "negative-scope",
  "negative-routing",
] as const;
const taskSchema = z
  .strictObject({
    id: name,
    kind: z.enum(kinds),
    inputDigest: hash,
    labelDigest: hash,
  })
  .readonly();
const variant = <T extends "control" | "candidate">(id: T) =>
  z.strictObject({ id: z.literal(id), promptDigest: hash }).readonly();
const manifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    provider: name,
    model: name,
    tools: z
      .array(name)
      .refine((v) => new Set(v).size === v.length)
      .readonly(),
    requirementsDigest: hash,
    evaluatorDigest: hash,
    fixtureRevision: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
    ordering: z.literal("task-repetition-control-candidate"),
    tasks: z
      .array(taskSchema)
      .length(6)
      .refine(
        (tasks) =>
          new Set(tasks.map((task) => task.id)).size === 6 &&
          tasks.every((task, index) => task.kind === kinds[index]),
        "Six distinct tasks in declared development/negative-holdout order required",
      )
      .readonly(),
    variants: z.tuple([variant("control"), variant("candidate")]).readonly(),
  })
  .readonly();
const provenanceSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({ kind: z.literal("injected"), fixtureDigest: hash })
    .readonly(),
  z
    .strictObject({
      kind: z.literal("native"),
      supported: z.literal(true),
      capabilityEvidenceDigest: hash,
    })
    .readonly(),
]);
const gradingSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("not_assessed") }).readonly(),
  z
    .strictObject({
      state: z.enum(["pass", "fail"]),
      evidenceDigest: hash,
    })
    .readonly(),
]);
const completedSchema = z
  .strictObject({
    state: z.literal("completed"),
    outputDigest: hash,
    grading: gradingSchema,
    usage: issueUsageSchema.readonly(),
  })
  .readonly();
const incompleteSchema = z
  .strictObject({
    state: z.enum(["error", "unresolved"]),
    diagnosticDigest: hash,
    usage: issueUsageSchema.readonly(),
  })
  .readonly();
const settlementSchema = z.union([completedSchema, incompleteSchema]);
const executionSchema = z.union([
  z.strictObject({ state: z.literal("scheduled") }).readonly(),
  z
    .strictObject({
      state: z.literal("admitted"),
      provenance: provenanceSchema,
    })
    .readonly(),
  z
    .strictObject({
      state: z.literal("settled"),
      provenance: provenanceSchema,
      result: settlementSchema,
    })
    .readonly(),
]);
const attemptSchema = z
  .strictObject({
    id: hash,
    taskId: name,
    repetition: z.number().int().min(1).max(3),
    variantId: z.enum(["control", "candidate"]),
    execution: executionSchema,
  })
  .readonly();
const stateSchema = z
  .strictObject({
    manifest: manifestSchema,
    manifestDigest: hash,
    freezeDigest: hash.nullable(),
    attempts: z.array(attemptSchema).readonly(),
  })
  .readonly();
const bindingSchema = z.strictObject({ manifestDigest: hash, attemptId: hash });
type Manifest = z.infer<typeof manifestSchema>;
type State = z.infer<typeof stateSchema>;

const isDevelopment = (task: z.infer<typeof taskSchema>) =>
  !task.kind.startsWith("negative-");
const developmentIds = (state: State) =>
  new Set(state.manifest.tasks.filter(isDevelopment).map((task) => task.id));
const developmentAttempts = (state: State) => {
  const ids = developmentIds(state);
  return state.attempts.filter((attempt) => ids.has(attempt.taskId));
};
const freezeIdentity = (state: State) =>
  digest({
    manifestDigest: state.manifestDigest,
    development: developmentAttempts(state),
  });

function scheduledAttempts(manifest: Manifest) {
  return manifest.tasks.flatMap((task) =>
    [1, 2, 3].flatMap((repetition) =>
      manifest.variants.map((variant) => {
        const slot = { taskId: task.id, repetition, variantId: variant.id };
        return { id: digest(slot), ...slot, execution: { state: "scheduled" } };
      }),
    ),
  );
}

function readState(input: unknown): State {
  const state = stateSchema.parse(input);
  const expected = scheduledAttempts(state.manifest);
  if (
    state.manifestDigest !== digest(state.manifest) ||
    state.attempts.length !== expected.length ||
    expected.some((slot, index) => {
      const actual = state.attempts[index];
      return (
        !actual ||
        actual.id !== slot.id ||
        actual.taskId !== slot.taskId ||
        actual.repetition !== slot.repetition ||
        actual.variantId !== slot.variantId
      );
    })
  ) {
    throw new Error(
      "Evaluation manifest, ordering or scheduled denominator drift",
    );
  }
  const development = developmentAttempts(state);
  const developmentComplete = development.every(
    (attempt) => attempt.execution.state === "settled",
  );
  if (
    state.freezeDigest !== null &&
    (!developmentComplete || state.freezeDigest !== freezeIdentity(state))
  ) {
    throw new Error(
      "Candidate freeze does not bind completed development accounting",
    );
  }
  const devIds = developmentIds(state);
  const sessions = new Set<string>();
  let scheduled = false;
  for (const attempt of state.attempts) {
    if (attempt.execution.state === "scheduled") {
      scheduled = true;
    } else {
      if (scheduled) throw new Error("Admission ordering drift");
      if (!devIds.has(attempt.taskId) && state.freezeDigest === null) {
        throw new Error("Holdout admission requires candidate freeze");
      }
      if (attempt.execution.state === "settled") {
        const sessionId =
          attempt.execution.result.usage.sessionId?.toLowerCase();
        if (sessionId) {
          if (sessions.has(sessionId)) {
            throw new Error(
              "Session usage already attributed to another attempt",
            );
          }
          sessions.add(sessionId);
        }
      }
    }
  }
  return state;
}

/** Internal host accounting, not an executor, evidence attestation or issue ledger. */
export function createInstructionEvaluation(input: unknown): State {
  const manifest = manifestSchema.parse(input);
  return readState({
    manifest,
    manifestDigest: digest(manifest),
    freezeDigest: null,
    attempts: scheduledAttempts(manifest),
  });
}

export function admitEvaluationAttempt(
  input: unknown,
  suppliedBinding: unknown,
  suppliedProvenance: unknown,
): State {
  const state = readState(input);
  const binding = bindingSchema.parse(suppliedBinding);
  const provenance = provenanceSchema.parse(suppliedProvenance);
  const next = state.attempts.find(
    (attempt) => attempt.execution.state === "scheduled",
  );
  if (
    binding.manifestDigest !== state.manifestDigest ||
    !next ||
    next.id !== binding.attemptId
  ) {
    throw new Error(
      "Admission must bind the next scheduled attempt exactly once",
    );
  }
  return readState({
    ...state,
    attempts: state.attempts.map((attempt) =>
      attempt.id === binding.attemptId
        ? { ...attempt, execution: { state: "admitted", provenance } }
        : attempt,
    ),
  });
}

export function settleEvaluationAttempt(
  input: unknown,
  suppliedBinding: unknown,
  suppliedResult: unknown,
): State {
  const state = readState(input);
  const binding = bindingSchema.parse(suppliedBinding);
  const result = settlementSchema.parse(suppliedResult);
  const attempt = state.attempts.find(
    (entry) => entry.id === binding.attemptId,
  );
  if (
    binding.manifestDigest !== state.manifestDigest ||
    !attempt ||
    attempt.execution.state !== "admitted"
  ) {
    throw new Error(
      "Only an exact admitted attempt can settle; no terminal overwrite",
    );
  }
  const provenance = attempt.execution.provenance;
  return readState({
    ...state,
    attempts: state.attempts.map((entry) =>
      entry.id === attempt.id
        ? { ...entry, execution: { state: "settled", provenance, result } }
        : entry,
    ),
  });
}

export function freezeEvaluationCandidate(input: unknown): State {
  const state = readState(input);
  if (state.freezeDigest !== null) throw new Error("Candidate already frozen");
  return readState({ ...state, freezeDigest: freezeIdentity(state) });
}

export function evaluationDevelopmentView(input: unknown) {
  const state = readState(input);
  return Object.freeze({
    manifestDigest: state.manifestDigest,
    development: Object.freeze(developmentAttempts(state)),
    holdouts: Object.freeze(
      state.manifest.tasks
        .filter((task) => !isDevelopment(task))
        .map((task) =>
          Object.freeze({
            id: task.id,
            inputDigest: task.inputDigest,
            labelDigest: task.labelDigest,
          }),
        ),
    ),
  });
}

export function summarizeInstructionEvaluation(input: unknown) {
  const state = readState(input);
  const execution = {
    scheduled: 0,
    admitted: 0,
    completed: 0,
    error: 0,
    unresolved: 0,
  };
  const grades = { pass: 0, fail: 0, not_assessed: 0 };
  const provenance = { injected: 0, native: 0 };
  let knownAttempts = 0;
  let knownNanoAiu = 0;
  for (const attempt of state.attempts) {
    const record = attempt.execution;
    if (record.state !== "scheduled") provenance[record.provenance.kind]++;
    if (record.state !== "settled") {
      execution[record.state]++;
      grades.not_assessed++;
      continue;
    }
    const result = record.result;
    execution[result.state]++;
    grades[
      result.state === "completed" ? result.grading.state : "not_assessed"
    ]++;
    if (result.usage.state === "complete") {
      if (result.usage.totalNanoAiu === undefined) {
        throw new Error("Complete usage requires an exact session total");
      }
      knownAttempts++;
      knownNanoAiu += result.usage.totalNanoAiu;
      if (!Number.isSafeInteger(knownNanoAiu))
        throw new Error("Usage subtotal overflow");
    }
  }
  return Object.freeze({
    scheduled: state.attempts.length,
    admitted: state.attempts.length - execution.scheduled,
    execution: Object.freeze(execution),
    grades: Object.freeze(grades),
    provenance: Object.freeze(provenance),
    usage: Object.freeze({
      knownAttempts,
      unknownAttempts: state.attempts.length - knownAttempts,
      knownNanoAiu,
    }),
  });
}
