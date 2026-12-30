import path from "node:path";
import { z } from "zod";
import {
  digest,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import {
  validationHostSchema,
  validationLimitationsSchema,
} from "./OrchestrationNativeValidation.js";

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const observedPath = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (value) =>
      !path.posix.isAbsolute(value) &&
      !value.includes("\\") &&
      !/[:*?\u0000-\u001f]/.test(value) &&
      value.split("/").every((part) => part && part !== "." && part !== ".."),
    "literal repository-relative path required",
  );
const literalPath = observedPath.refine(
  (value) => !/[[\]]/.test(value),
  "scope patterns are not allowed",
);
const scopes = z
  .array(z.union([z.literal("."), literalPath]))
  .min(1)
  .max(100);
const validationSchema = z.strictObject({
  revision: sha,
  configurationRevision: z.number().int().positive(),
  commandsDigest: hash,
  state: z.literal("passed"),
  evaluatedScope: z.number().int().positive(),
  host: validationHostSchema.optional(),
  limitations: validationLimitationsSchema.optional(),
  checks: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        command: z.string().min(1).optional(),
        state: z.literal("passed"),
        exitCode: z.literal(0),
        evaluatedScope: z.number().int().positive(),
        stdoutDigest: hash,
        stderrDigest: hash,
      }),
    )
    .min(1),
});
const provenanceSchema = z.strictObject({
  trust: z.literal("trusted-local"),
  backendAttested: z.literal(false),
  revision: sha,
  remoteHead: sha,
  retainedLocalHead: sha,
  targetRevision: sha,
  parents: z.array(sha).min(1),
  scopes,
  changedPaths: z.array(observedPath).min(1),
  diffAgainstTarget: z.string().min(1),
  // An unchanged retained candidate legitimately has no new retained-head diff.
  diffAgainstRetainedHead: z.string(),
});

/** Internal evidence only: neither a clean verdict nor publication authority. */
export const postPrReviewEvidenceSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    invocation: z.string().min(1),
    intent: hash,
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    branch: z.string().min(1),
    revision: sha,
    baseRevision: sha,
    scopes,
    artifactsDigest: hash,
    contractsDigest: hash,
    preBindingRequestDigest: hash,
    validation: validationSchema,
    provenance: provenanceSchema,
    // The producer has local captured facts, not an authoritative source timestamp.
    sourceTimestamp: z.null(),
  })
  .superRefine((value, context) => {
    if (
      value.validation.revision !== value.revision ||
      value.provenance.revision !== value.revision ||
      value.provenance.targetRevision !== value.baseRevision ||
      digest(value.provenance.scopes) !== digest(value.scopes) ||
      value.provenance.parents.includes(value.revision) ||
      value.validation.evaluatedScope !==
        value.validation.checks.reduce(
          (sum, check) => sum + check.evaluatedScope,
          0,
        ) ||
      value.provenance.changedPaths.some(
        (file) =>
          !value.scopes.some(
            (scope) =>
              scope === "." || file === scope || file.startsWith(`${scope}/`),
          ),
      )
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Contradictory post-PR review evidence revision, scope or coverage",
      });
    }
  });

/**
 * Capture the producer's PRE-BINDING artifacts/contracts and request. The caller
 * embeds the result afterward; the launch recorder separately hashes the final
 * dispatched request. Zod parsing clones all nested evidence and scope arrays.
 */
export function buildPostPrReviewEvidence(request: OrchestrationWorkerRequest) {
  try {
    if (
      request.stage !== "review" ||
      request.task.projectId !== request.project.id ||
      request.task.baseBranch !== request.baseRevision
    )
      throw new Error("Review stage and matching task/project/base required");
    const implementation = z
      .object({
        provenance: provenanceSchema,
        evidenceBinding: z.never().optional(),
      })
      .parse(JSON.parse(request.artifacts.implement ?? ""));
    const validation = validationSchema.parse(
      JSON.parse(request.artifacts.verify ?? ""),
    );
    return postPrReviewEvidenceSchema.parse({
      schemaVersion: 1,
      invocation: request.invocation,
      intent: request.intent,
      projectId: request.project.id,
      taskId: request.task.id,
      branch: request.task.branch,
      revision: request.revision,
      baseRevision: request.baseRevision,
      scopes: request.task.scopes,
      artifactsDigest: digest(request.artifacts),
      contractsDigest: digest(request.contracts),
      preBindingRequestDigest: digest(request),
      validation,
      provenance: implementation.provenance,
      sourceTimestamp: null,
    });
  } catch (cause) {
    // Preserve the validation/decoding cause; never dispatch with partial evidence.
    throw new Error("Invalid post-PR review evidence", { cause });
  }
}

// Initial review has no merge provenance and accepts the public minimal host
// validation contract. Missing optional facts are null, never inferred.
const initialRunBindingSchema = z.strictObject({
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
const initialValidationSchema = z.strictObject({
  revision: sha.nullable(),
  configurationRevision: z.number().int().positive().nullable(),
  commandsDigest: hash.nullable(),
  state: z.literal("passed"),
  evaluatedScope: z.number().int().positive(),
  host: validationHostSchema.optional(),
  limitations: validationLimitationsSchema.optional(),
  checks: z
    .array(
      z.strictObject({
        name: z.string().min(1).nullable(),
        command: z.string().min(1).optional(),
        state: z.literal("passed"),
        exitCode: z.literal(0).nullable(),
        evaluatedScope: z.number().int().positive().nullable(),
        stdoutDigest: hash.nullable(),
        stderrDigest: hash.nullable(),
      }),
    )
    .min(1),
});

/** Internal initial-producer evidence, not a verdict or publication grant. */
export const initialReviewEvidenceSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    producer: z.literal("initial-review"),
    invocation: z.string().min(1),
    intent: hash,
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    branch: z.string().min(1),
    revision: sha,
    baseRevision: sha.nullable(),
    scopes,
    artifactsDigest: hash,
    contractsDigest: hash,
    preBindingRequestDigest: hash,
    binding: initialRunBindingSchema,
    bindingDigest: hash,
    initialRevision: sha,
    attempt: z.number().int().min(1).max(100),
    approvedArtifactsDigest: hash,
    originalImplementationInvocation: z.string().min(1),
    originalImplementationRequestDigest: hash,
    validationDigest: hash,
    validation: initialValidationSchema,
    trust: z.literal("trusted-local"),
    backendAttested: z.literal(false),
    sourceTimestamp: z.null(),
  })
  .superRefine((value, context) => {
    const validation = value.validation;
    if (
      value.bindingDigest !== digest(value.binding) ||
      value.approvedArtifactsDigest !== value.binding.approvedArtifactsDigest ||
      value.originalImplementationRequestDigest !==
        value.binding.originalRequestDigest ||
      (validation.revision !== null &&
        validation.revision !== value.revision) ||
      (validation.configurationRevision !== null &&
        validation.configurationRevision !==
          value.binding.configurationRevision) ||
      (validation.checks.every((check) => check.evaluatedScope !== null) &&
        validation.evaluatedScope !==
          validation.checks.reduce(
            (sum, check) => sum + check.evaluatedScope!,
            0,
          ))
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Contradictory initial-review identity, validation or coverage",
      });
    }
  });

/**
 * Capture the unchanged verify wrapper before embedding. Unknown validation
 * extensions remain in that hashed wrapper, not normalized envelope authority.
 */
export function buildInitialReviewEvidence(
  input: OrchestrationWorkerRequest,
  context: {
    binding: z.infer<typeof initialRunBindingSchema>;
    bindingDigest: string;
    initialRevision: string;
    attempt: number;
    originalRequest: OrchestrationWorkerRequest;
  },
) {
  try {
    const request = structuredClone(input);
    const original = structuredClone(context.originalRequest);
    const binding = initialRunBindingSchema.parse(context.binding);
    if (
      request.stage !== "review" ||
      original.stage !== "implement" ||
      request.task.projectId !== request.project.id ||
      original.task.projectId !== original.project.id ||
      digest(original) !== binding.originalRequestDigest ||
      digest(original.task) !== binding.taskDigest ||
      digest(original.artifacts) !== binding.approvedArtifactsDigest ||
      digest(request.project) !== digest(original.project) ||
      digest({ ...request.task, brief: original.task.brief }) !==
        binding.taskDigest ||
      request.baseRevision !== original.baseRevision ||
      digest(request.contracts) !== digest(original.contracts)
    )
      throw new Error(
        "Initial review request and original host binding disagree",
      );
    const wrapper = z
      .object({
        revision: sha,
        validation: z.unknown(),
        approvedArtifacts: z.unknown(),
        originalImplementationInvocation: z.string().min(1),
        originalImplementationRequestDigest: hash,
        trust: z.literal("trusted-local"),
        backendAttested: z.literal(false),
        evidenceBinding: z.never().optional(),
      })
      .parse(JSON.parse(request.artifacts.verify ?? ""));
    const approvedArtifacts = { ...request.artifacts };
    if (original.artifacts.verify === undefined)
      delete approvedArtifacts.verify;
    else approvedArtifacts.verify = original.artifacts.verify;
    if (
      wrapper.revision !== request.revision ||
      digest(wrapper.approvedArtifacts) !== binding.approvedArtifactsDigest ||
      digest(approvedArtifacts) !== binding.approvedArtifactsDigest ||
      wrapper.originalImplementationInvocation !== original.invocation ||
      wrapper.originalImplementationRequestDigest !==
        binding.originalRequestDigest
    )
      throw new Error(
        "Initial review verification wrapper disagrees with host binding",
      );
    const supplied = z
      .object({
        revision: sha.optional(),
        configurationRevision: z.number().int().positive().optional(),
        commandsDigest: hash.optional(),
        state: z.literal("passed"),
        evaluatedScope: z.number().int().positive(),
        host: validationHostSchema.optional(),
        limitations: validationLimitationsSchema.optional(),
        checks: z
          .array(
            z.object({
              name: z.string().min(1).optional(),
              command: z.string().min(1).optional(),
              state: z.literal("passed"),
              exitCode: z.literal(0).optional(),
              evaluatedScope: z.number().int().positive().optional(),
              stdoutDigest: hash.optional(),
              stderrDigest: hash.optional(),
            }),
          )
          .min(1),
      })
      .parse(wrapper.validation);
    return initialReviewEvidenceSchema.parse({
      schemaVersion: 1,
      producer: "initial-review",
      invocation: request.invocation,
      intent: request.intent,
      projectId: request.project.id,
      taskId: request.task.id,
      branch: request.task.branch,
      revision: request.revision,
      baseRevision: request.baseRevision ?? null,
      scopes: request.task.scopes,
      artifactsDigest: digest(request.artifacts),
      contractsDigest: digest(request.contracts),
      preBindingRequestDigest: digest(request),
      binding,
      bindingDigest: context.bindingDigest,
      initialRevision: context.initialRevision,
      attempt: context.attempt,
      approvedArtifactsDigest: binding.approvedArtifactsDigest,
      originalImplementationInvocation: original.invocation,
      originalImplementationRequestDigest: binding.originalRequestDigest,
      validationDigest: digest(wrapper.validation),
      validation: {
        revision: supplied.revision ?? null,
        configurationRevision: supplied.configurationRevision ?? null,
        commandsDigest: supplied.commandsDigest ?? null,
        state: supplied.state,
        evaluatedScope: supplied.evaluatedScope,
        ...(supplied.host ? { host: supplied.host } : {}),
        ...(supplied.limitations ? { limitations: supplied.limitations } : {}),
        checks: supplied.checks.map((check) => ({
          name: check.name ?? null,
          ...(check.command ? { command: check.command } : {}),
          state: check.state,
          exitCode: check.exitCode ?? null,
          evaluatedScope: check.evaluatedScope ?? null,
          stdoutDigest: check.stdoutDigest ?? null,
          stderrDigest: check.stderrDigest ?? null,
        })),
      },
      trust: "trusted-local",
      backendAttested: false,
      sourceTimestamp: null,
    });
  } catch (cause) {
    throw new Error("Invalid initial-review evidence", { cause });
  }
}
