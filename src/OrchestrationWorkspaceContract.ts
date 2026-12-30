import path from "node:path";
import { z } from "zod";
import { copilotPhaseModelSchema } from "./CopilotModelRouting.js";
import { githubAccountAuthenticationSchema } from "./OrchestrationGithubAccount.js";
import {
  issueLimitsPolicySchema,
  type IssueLimitsPolicy,
} from "./OrchestrationIssueLimits.js";
import {
  assertCopilotFileScopes,
  copilotCliVersionSchema,
  copilotNativeAdmissionPolicySchema,
  copilotExecutionControlsSchema,
} from "./CopilotExecutionControls.js";
import {
  parseOrchestrationCatalog,
  type OrchestrationProject,
  type OrchestrationTask,
} from "./MultiProjectProtocol.js";

export const workspaceActionSchema = z.enum([
  "discover",
  "investigate",
  "implement",
  "publish-item",
  "publish-pr",
  "downstream",
]);
export type WorkspaceAction = z.infer<typeof workspaceActionSchema>;
const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const literalScope = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (value) =>
      value === "." ||
      (!path.posix.isAbsolute(value) &&
        !value.includes("\\") &&
        !/[:*?[\]\u0000-\u001f]/.test(value) &&
        value
          .split("/")
          .every((part) => part && part !== "." && part !== "..")),
    "literal repository-relative scope required",
  );
export const workspaceFocusSchema = z.strictObject({
  mode: z.enum(["observe", "propose", "execute"]),
  projectIds: z.array(identifier).max(100),
  team: z.string().trim().min(1).max(200).optional(),
  iteration: z.string().trim().min(1).max(200).optional(),
  query: z.string().trim().min(1).max(4000).optional(),
  priorities: z.record(identifier, z.number().int().min(-1000).max(1000)),
  maxConcurrency: z.number().int().min(1).max(16),
  /** Workspace-wide active native deliveries; absent means 1. */
  maxActiveDeliveries: z.number().int().min(1).max(16).optional(),
  budgets: z.strictObject({
    maxItems: z.number().int().min(1).max(1000),
    maxAttempts: z.number().int().min(1).max(3),
    maxRuntimeMs: z.number().int().min(100).max(3_600_000),
  }),
  permissions: z
    .array(
      z.strictObject({
        projectId: identifier,
        action: workspaceActionSchema,
      }),
    )
    .max(600),
});
export type WorkspaceFocus = z.infer<typeof workspaceFocusSchema>;
export const workspaceContractRouteSchema = z.strictObject({
  id: identifier,
  version: z.number().int().positive(),
  producer: identifier,
  consumer: identifier,
  contract: identifier,
  consumedDigest: z.string().regex(/^[a-f0-9]{64}$/),
  supersedes: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  scopes: z.array(literalScope).min(1).max(100),
  baseBranch: z.string().min(1).max(200),
  acceptance: z
    .array(
      z.strictObject({
        label: identifier,
        command: z.string().trim().min(1).max(4000),
      }),
    )
    .min(1)
    .max(50),
  maxDepth: z.number().int().min(1).max(100),
  maxTasks: z.number().int().min(1).max(1000),
});
export type WorkspaceContractRoute = z.infer<
  typeof workspaceContractRouteSchema
>;
export const workspaceDiscoveryAuthenticationSchema = z.union([
  z.strictObject({
    kind: z.literal("azure-cli"),
    expectedIdentity: z.string().trim().min(1).max(200).email(),
  }),
  githubAccountAuthenticationSchema,
]);
export const workspaceDiscoverySourceSchema = z
  .strictObject({
    id: identifier,
    projectId: identifier,
    hub: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("github"),
        repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
      }),
      z.strictObject({
        kind: z.literal("ado"),
        organization: z.string().regex(/^[A-Za-z0-9_-]+$/),
        project: z.string().min(1).max(200),
        repository: z.string().min(1).max(200),
      }),
    ]),
    selector: z.union([
      z.strictObject({ assignedTo: z.string().min(1).max(200) }),
      z.strictObject({ optedInLabel: z.string().min(1).max(100) }),
      z.strictObject({
        assignedToOrLabel: z.strictObject({
          assignedTo: z.string().min(1).max(200),
          optedInLabel: z.string().min(1).max(100),
        }),
      }),
    ]),
    workItemTypes: z
      .array(z.string().trim().min(1).max(200))
      .min(1)
      .max(20)
      .refine(
        (types) => new Set(types).size === types.length,
        "duplicate work item type",
      )
      .optional(),
    authentication: workspaceDiscoveryAuthenticationSchema.optional(),
    pageSize: z.number().int().min(1).max(20).default(10),
    maxPages: z.number().int().min(1).max(20).default(5),
    includeReviewFeedback: z.boolean().default(true),
    includeDependencies: z.boolean().default(true),
    workflow: z
      .strictObject({
        kind: z.literal("github-labels"),
        approver: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/),
      })
      .optional(),
  })
  .refine(
    (source) =>
      !source.workflow ||
      (source.hub.kind === "github" && !source.includeReviewFeedback),
    "GitHub label workflow requires GitHub and separate plan/review comments (includeReviewFeedback=false)",
  )
  .refine(
    (source) => !source.workItemTypes || source.hub.kind === "ado",
    "workItemTypes requires an ADO discovery source",
  )
  .refine(
    (source) =>
      !source.authentication ||
      (source.authentication.kind === "azure-cli"
        ? source.hub.kind === "ado"
        : source.hub.kind === "github"),
    "discovery authentication must match its hub provider",
  );
export type WorkspaceDiscoverySource = z.infer<
  typeof workspaceDiscoverySourceSchema
>;
export const workspacePhaseDefinitionSchema = z.strictObject({
  stage: z.enum(["specify", "plan", "decompose", "implement", "review", "fix"]),
  agentName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/),
  definitionPath: z
    .string()
    .refine(
      (value) => path.isAbsolute(value),
      "absolute definition path required",
    ),
  definitionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  pluginDirectory: z
    .string()
    .min(1)
    .refine(path.isAbsolute, "plugin directory must be absolute")
    .optional(),
  pluginManifestDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  model: copilotPhaseModelSchema,
});
/**
 * Host opt-in (#90): the followed PRs are declared bug fixes. Proof tests are
 * host-selected from the diff by suffix; checks name registered local validation.
 */
const proofCheckLabels = z
  .array(z.string().trim().min(1).max(200))
  .max(20)
  .refine((values) => new Set(values).size === values.length, "duplicate");
export const failBeforeFixPolicySchema = z.strictObject({
  testFileSuffixes: z
    .array(
      z
        .string()
        .min(2)
        .max(50)
        .refine(
          (value) => !/[*?[\]:!\\/\0]/.test(value) && !value.includes(".."),
          "invalid test file suffix",
        ),
    )
    .min(1)
    .max(20),
  targetChecks: proofCheckLabels.min(1),
  protectedChecks: proofCheckLabels.optional(),
  kindLabels: z
    .strictObject({
      bugFix: proofCheckLabels.min(1).optional(),
      feature: proofCheckLabels.min(1).optional(),
      documentation: proofCheckLabels.min(1).optional(),
      refactor: proofCheckLabels.min(1).optional(),
    })
    .refine((kinds) => {
      const all = Object.values(kinds).flat();
      return all.length > 0 && new Set(all).size === all.length;
    }, "kind labels must be non-empty and unique across kinds")
    .optional(),
});
export const workspaceLocalValidationSchema = z.strictObject({
  projectId: identifier,
  label: z.string().trim().min(1).max(200),
  executable: z
    .string()
    .min(1)
    .refine(path.isAbsolute, "absolute validation executable required"),
  args: z
    .array(
      z
        .string()
        .max(8000)
        .refine((value) => !value.includes("\0")),
    )
    .max(100),
  timeoutMs: z.number().int().min(1000).max(240000),
});
export interface WorkspaceConfiguration {
  schemaVersion: 1;
  revision: number;
  id: string;
  projects: OrchestrationProject[];
  routes: WorkspaceContractRoute[];
  discovery: WorkspaceDiscoverySource[];
  taskTemplates: OrchestrationTask[];
  focus: WorkspaceFocus;
  runtime: {
    framework: "devsquad";
    agent: string;
    model: string;
    command: string;
    expectedVersion?: string;
    admissionPolicy?: z.infer<typeof copilotNativeAdmissionPolicySchema>;
    executionTrust?: "independent-backend" | "trusted-local";
    executionControls?: import("./CopilotExecutionControls.js").CopilotExecutionControls;
    issueLimits?: IssueLimitsPolicy;
    changeRequests?: {
      sourceId: string;
      targetBranch: string;
      draft: boolean;
      publicationReadiness?: "trusted-local-reviewed";
      /** Opt-in: a current bounded-local policy decision may authorize draft publication instead of human plan approval. */
      publicationAuthority?: "bounded-local-policy";
      followup?: {
        pullRequests: number[];
        /** `none` is ADO readiness-only follow-up; GitHub requires `fix`. */
        reviewComments: "fix" | "none";
        readiness?: {
          comment: boolean;
          /** #91 evidence-only risk lane; on unless explicitly false. */
          risk?: boolean;
          failBeforeFix?: z.infer<typeof failBeforeFixPolicySchema>;
          /** #151 opt-in: GitHub only, exactly this rule's repository and target. */
          unprotectedTarget?: { repository: string; baseRef: string };
          /** Required for ADO sources; rejected for GitHub sources. */
          ado?: { authorizedApprovers: string[]; deadlineMs: number };
        };
      };
    }[];
    localValidation?: z.infer<typeof workspaceLocalValidationSchema>[];
    proposalPolicy?: {
      kind: "bounded-local";
      rules: {
        sourceId: string;
        taskTemplateId: string;
        needsInputTerms?: string[];
      }[];
    };
    reviewLoop?: { maxIterations: number };
    planningOverrides?: {
      sourceId: string;
      itemId: string;
      investigationOnly: true;
      template: OrchestrationTask;
    }[];
    phaseDefinitions: z.infer<typeof workspacePhaseDefinitionSchema>[];
  };
  pollIntervalMs: number;
  /** Opt-in bounded idle backoff for the local service pass loop. */
  pollBackoff?: { maxIntervalMs: number; multiplier: number };
}
const projectSchema = z.custom<OrchestrationProject>((value) => {
  try {
    parseOrchestrationCatalog({
      id: "validation",
      projects: [value],
      tasks: [],
    });
    return true;
  } catch {
    return false;
  }
}, "invalid project registration");
export const workspaceConfigurationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.number().int().positive(),
  id: identifier,
  projects: z.array(projectSchema).max(100),
  routes: z.array(workspaceContractRouteSchema).max(1000),
  discovery: z.array(workspaceDiscoverySourceSchema).max(100).default([]),
  taskTemplates: z.array(z.custom<OrchestrationTask>()).max(1000).default([]),
  focus: workspaceFocusSchema,
  runtime: z.strictObject({
    framework: z.literal("devsquad"),
    agent: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/),
    command: z
      .string()
      .min(1)
      .max(1000)
      .refine((value) => !/[\u0000-\u001f]/.test(value), "invalid executable"),
    expectedVersion: copilotCliVersionSchema.optional(),
    admissionPolicy: copilotNativeAdmissionPolicySchema.optional(),
    executionTrust: z.enum(["independent-backend", "trusted-local"]).optional(),
    executionControls: copilotExecutionControlsSchema.optional(),
    issueLimits: issueLimitsPolicySchema.optional(),
    changeRequests: z
      .array(
        z.strictObject({
          sourceId: identifier,
          targetBranch: z.string().min(1).max(200),
          draft: z.boolean(),
          publicationReadiness: z.literal("trusted-local-reviewed").optional(),
          publicationAuthority: z.literal("bounded-local-policy").optional(),
          followup: z
            .strictObject({
              pullRequests: z
                .array(z.number().int().positive())
                .min(1)
                .max(100)
                .refine(
                  (values) => new Set(values).size === values.length,
                  "duplicate PR follow-up",
                ),
              reviewComments: z.enum(["fix", "none"]),
              readiness: z
                .strictObject({
                  comment: z.boolean(),
                  // #91 evidence-only risk lane; on unless explicitly false.
                  risk: z.boolean().optional(),
                  failBeforeFix: failBeforeFixPolicySchema.optional(),
                  // #151: no branch protection on this exact repository/base.
                  unprotectedTarget: z
                    .strictObject({
                      repository: z
                        .string()
                        .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
                      baseRef: z.string().min(1).max(200),
                    })
                    .optional(),
                  ado: z
                    .strictObject({
                      // ADO identity GUIDs allowed to satisfy the human gate.
                      authorizedApprovers: z
                        .array(
                          z
                            .string()
                            .regex(
                              /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
                            )
                            .transform((id) => id.toLowerCase()),
                        )
                        .min(1)
                        .max(100)
                        .refine(
                          (ids) => new Set(ids).size === ids.length,
                          "duplicate authorized approver",
                        ),
                      deadlineMs: z
                        .number()
                        .int()
                        .min(5_000)
                        .max(300_000)
                        .default(60_000),
                    })
                    .optional(),
                })
                .optional(),
            })
            .optional(),
        }),
      )
      .min(1)
      .max(100)
      .optional(),
    localValidation: z
      .array(workspaceLocalValidationSchema)
      .min(1)
      .max(100)
      .optional(),
    proposalPolicy: z
      .strictObject({
        kind: z.literal("bounded-local"),
        rules: z
          .array(
            z.strictObject({
              sourceId: identifier,
              taskTemplateId: identifier,
              needsInputTerms: z
                .array(z.string().trim().min(3).max(100))
                .min(1)
                .max(50)
                .optional(),
            }),
          )
          .min(1)
          .max(100),
      })
      .optional(),
    phaseDefinitions: z
      .array(workspacePhaseDefinitionSchema)
      .max(6)
      .default([]),
    reviewLoop: z
      .strictObject({
        maxIterations: z.number().int().min(1).max(100).default(10),
      })
      .optional(),
    planningOverrides: z
      .array(
        z.strictObject({
          sourceId: identifier,
          itemId: z.string().regex(/^[1-9][0-9]*$/),
          investigationOnly: z.literal(true),
          template: z.custom<OrchestrationTask>(),
        }),
      )
      .max(100)
      .optional(),
  }),
  pollIntervalMs: z.number().int().min(100).max(3_600_000),
  pollBackoff: z
    .strictObject({
      maxIntervalMs: z.number().int().min(100).max(3_600_000),
      multiplier: z.number().gt(1).max(10),
    })
    .optional(),
});
export function parseWorkspaceConfiguration(
  value: unknown,
): WorkspaceConfiguration {
  const config = workspaceConfigurationSchema.parse(value);
  if (
    config.pollBackoff &&
    config.pollBackoff.maxIntervalMs < config.pollIntervalMs
  )
    throw new Error(
      "pollBackoff.maxIntervalMs must be at least pollIntervalMs",
    );
  const catalog = parseOrchestrationCatalog({
    id: config.id,
    projects: config.projects,
    tasks: config.taskTemplates,
  });
  if (catalog.tasks.some((task) => task.pullRequest || task.sourceItem))
    throw new Error(
      "task templates cannot register source items or change requests",
    );
  config.taskTemplates = catalog.tasks;
  const overrides = config.runtime.planningOverrides ?? [];
  if (
    new Set(overrides.map((rule) => `${rule.sourceId}/${rule.itemId}`)).size !==
    overrides.length
  )
    throw new Error("Duplicate issue planning override");
  for (const rule of overrides) {
    const source = config.discovery.find(
      (source) => source.id === rule.sourceId,
    );
    if (!source?.workflow || source.projectId !== rule.template.projectId)
      throw new Error(
        "Issue planning override requires matching GitHub label workflow",
      );
    const parsed = parseOrchestrationCatalog({
      id: config.id,
      projects: config.projects,
      tasks: [rule.template],
    }).tasks[0]!;
    if (
      parsed.sourceItem ||
      parsed.pullRequest ||
      parsed.dependsOn.length ||
      parsed.requiresContracts.length
    )
      throw new Error(
        "Investigation overrides cannot contain execution dependencies/authority",
      );
    if (config.runtime.executionControls)
      assertCopilotFileScopes(parsed.scopes);
    rule.template = parsed;
  }
  if (config.runtime.executionControls)
    for (const task of config.taskTemplates)
      assertCopilotFileScopes(task.scopes);
  if (
    config.runtime.phaseDefinitions.some(
      (definition) => definition.pluginDirectory,
    ) &&
    !config.runtime.executionControls
  )
    throw new Error(
      "process-local plugins require explicit local-files controls",
    );
  if (
    config.runtime.phaseDefinitions.some(
      (definition) =>
        Boolean(definition.pluginDirectory) !==
        Boolean(definition.pluginManifestDigest),
    )
  )
    throw new Error(
      "process-local plugins require a directory and pinned manifest digest",
    );
  const ids = new Set(config.projects.map((project) => project.id));
  const unique = (values: string[], label: string) => {
    if (new Set(values).size !== values.length)
      throw new Error(`duplicate ${label}`);
  };
  unique(
    (config.runtime.changeRequests ?? []).map((rule) => rule.sourceId),
    "change request source",
  );
  for (const rule of config.runtime.changeRequests ?? []) {
    const source = config.discovery.find((entry) => entry.id === rule.sourceId);
    const templates = config.taskTemplates.filter(
      (task) => task.projectId === source?.projectId,
    );
    if (
      !source ||
      templates.length !== 1 ||
      /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(rule.targetBranch) ||
      rule.targetBranch === templates[0]!.branch
    )
      throw new Error(
        "change request target requires one registered source/template and an explicit distinct target branch, not a commit SHA",
      );
    parseOrchestrationCatalog({
      id: config.id,
      projects: config.projects,
      tasks: [{ ...templates[0]!, baseBranch: rule.targetBranch }],
    });
    const followup = rule.followup;
    if (
      rule.publicationAuthority &&
      (rule.publicationReadiness !== "trusted-local-reviewed" ||
        !rule.draft ||
        config.runtime.executionTrust !== "trusted-local" ||
        !config.runtime.proposalPolicy?.rules.some(
          (policy) => policy.sourceId === rule.sourceId,
        ))
    )
      throw new Error(
        "bounded-local-policy publication authority requires trusted-local-reviewed draft publication and a bounded-local policy rule for the same source",
      );
    if (followup) {
      const ado = source.hub.kind === "ado";
      if (
        ado
          ? source.authentication?.kind !== "azure-cli" ||
            followup.reviewComments !== "none" ||
            !followup.readiness?.ado ||
            followup.readiness.comment ||
            followup.readiness.risk === true ||
            followup.readiness.failBeforeFix
          : followup.reviewComments !== "fix" || followup.readiness?.ado
      )
        throw new Error(
          "ADO follow-up is readiness-only: azure-cli authentication, reviewComments none and readiness.ado without a comment, risk or fail-before-fix; GitHub follow-up uses reviewComments fix without readiness.ado",
        );
      const unprotected = followup.readiness?.unprotectedTarget;
      if (
        unprotected &&
        (source.hub.kind !== "github" ||
          unprotected.repository !== source.hub.repository ||
          unprotected.baseRef !== rule.targetBranch)
      )
        throw new Error(
          "readiness.unprotectedTarget must name exactly the GitHub source repository and change request target branch",
        );
    }
    const proof = rule.followup?.readiness?.failBeforeFix;
    if (
      proof &&
      [...proof.targetChecks, ...(proof.protectedChecks ?? [])].some(
        (label) =>
          !config.runtime.localValidation?.some(
            (check) =>
              check.projectId === source.projectId && check.label === label,
          ),
      )
    )
      throw new Error(
        "fail-before-fix checks must name registered local validation for the source project",
      );
  }
  if (config.runtime.localValidation) {
    if (!config.runtime.executionControls)
      throw new Error(
        "local validation requires explicit bounded execution controls",
      );
    unique(
      config.runtime.localValidation.map(
        (check) => `${check.projectId}:${check.label}`,
      ),
      "local validation",
    );
    for (const check of config.runtime.localValidation) {
      const templates = config.taskTemplates.filter(
        (task) => task.projectId === check.projectId,
      );
      if (
        !ids.has(check.projectId) ||
        templates.length !== 1 ||
        templates[0]!.acceptance.find((item) => item.label === check.label)
          ?.command !== JSON.stringify([check.executable, ...check.args])
      )
        throw new Error(
          "local validation must match one exact trusted template acceptance argv",
        );
    }
    for (const projectId of new Set(
      config.runtime.localValidation.map((check) => check.projectId),
    )) {
      const template = config.taskTemplates.find(
        (task) => task.projectId === projectId,
      )!;
      if (
        template.acceptance.some(
          (criterion) =>
            !config.runtime.localValidation!.some(
              (check) =>
                check.projectId === projectId &&
                check.label === criterion.label,
            ),
        )
      )
        throw new Error(
          "local validation must cover every trusted acceptance criterion",
        );
    }
  }
  unique(config.focus.projectIds, "focused project");
  unique(
    config.focus.permissions.map(
      (grant) => `${grant.projectId}:${grant.action}`,
    ),
    "permission",
  );
  unique(
    config.routes.map((route) => route.id),
    "route",
  );
  unique(
    config.discovery.map((source) => source.id),
    "discovery source",
  );
  unique(
    config.runtime.phaseDefinitions.map((definition) => definition.stage),
    "phase definition",
  );
  if (config.runtime.proposalPolicy) {
    if (
      config.runtime.executionTrust !== "trusted-local" ||
      !config.runtime.executionControls
    )
      throw new Error(
        "bounded-local policy requires trusted-local execution and explicit local-files controls",
      );
    unique(
      config.runtime.proposalPolicy.rules.map((rule) => rule.sourceId),
      "policy source",
    );
    for (const rule of config.runtime.proposalPolicy.rules) {
      const source = config.discovery.find(
        (source) => source.id === rule.sourceId,
      );
      const templates = config.taskTemplates.filter(
        (task) => task.projectId === source?.projectId,
      );
      const template = templates[0];
      if (
        !source ||
        templates.length !== 1 ||
        template?.id !== rule.taskTemplateId
      )
        throw new Error(
          "bounded-local policy requires one exact registered source/project task template",
        );
      assertCopilotFileScopes(template.scopes);
      if (
        template.dependsOn.length ||
        template.requiresContracts.length ||
        template.providesContracts.length ||
        template.labels.length
      )
        throw new Error(
          "bounded-local policy cannot authorize labeled, dependent or contract-publishing templates",
        );
    }
  }
  const githubAccounts = new Map<string, string>();
  for (const source of config.discovery) {
    if (source.hub.kind === "github") {
      const repository = source.hub.repository.toLowerCase();
      const account =
        source.authentication?.kind === "github-cli"
          ? source.authentication.account.toLowerCase()
          : "";
      if (
        githubAccounts.has(repository) &&
        githubAccounts.get(repository) !== account
      )
        throw new Error(
          "GitHub repository sources require one consistent account binding",
        );
      githubAccounts.set(repository, account);
    }
    const project = config.projects.find(
      (project) => project.id === source.projectId,
    );
    if (
      !project ||
      JSON.stringify(
        project.hub.kind === "github"
          ? { kind: "github", repository: project.hub.repository }
          : {
              kind: "ado",
              organization: project.hub.organization,
              project: project.hub.project,
              repository: project.hub.repository,
            },
      ) !== JSON.stringify(source.hub)
    )
      throw new Error("discovery source must match exact registered hub");
  }
  const referenced = [
    ...config.focus.projectIds,
    ...Object.keys(config.focus.priorities),
    ...config.focus.permissions.map((grant) => grant.projectId),
  ];
  if (referenced.some((id) => !ids.has(id)))
    throw new Error("focus references unregistered project");
  const edges = new Map<string, string[]>();
  const signatures = new Set<string>();
  for (const route of config.routes) {
    if (
      !ids.has(route.producer) ||
      !ids.has(route.consumer) ||
      route.producer === route.consumer
    )
      throw new Error("route requires distinct registered projects");
    const producer = config.projects.find(
      (project) => project.id === route.producer,
    )!;
    const consumer = config.projects.find(
      (project) => project.id === route.consumer,
    )!;
    if (producer.mode !== "integrated" || consumer.mode !== "integrated")
      throw new Error("contract routes require integrated projects");
    const signature = `${route.producer}:${route.consumer}:${route.contract}`;
    if (signatures.has(signature)) throw new Error("ambiguous contract route");
    signatures.add(signature);
    if (
      !/^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(route.baseBranch) ||
      route.baseBranch.includes("..") ||
      route.baseBranch.endsWith("/") ||
      route.baseBranch.endsWith(".lock")
    )
      throw new Error("invalid route base branch");
    unique(
      route.acceptance.map((item) => item.label),
      "acceptance label",
    );
    edges.set(route.producer, [
      ...(edges.get(route.producer) ?? []),
      route.consumer,
    ]);
  }
  const active = new Set<string>(),
    visited = new Set<string>();
  const visit = (id: string) => {
    if (active.has(id)) throw new Error("contract route cycle");
    if (visited.has(id)) return;
    active.add(id);
    for (const next of edges.get(id) ?? []) visit(next);
    active.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
  return config;
}
export interface WorkspaceEvent {
  sequence: number;
  key: string;
  version: number;
  kind: string;
  at: string;
  valueDigest: string;
}
export interface WorkspaceStore {
  acquireServiceOwnerLock?(expected?: string): {
    identity: string;
    release(): void;
  } | null;
  /** Captured host guards, for atomic mutations in the same SQLite journal. */
  guards?(): readonly WorkspaceStoreGuard[];
  read(key: string): { version: number; value: unknown | null };
  compareAndSwap(
    key: string,
    expectedVersion: number,
    value: unknown,
    event: { kind: string; at: string },
  ): boolean;
  events(after?: number): WorkspaceEvent[];
  withGuard(guard: WorkspaceStoreGuard): WorkspaceStore;
}
export interface WorkspaceStoreGuard {
  key: string;
  version: number;
  valueDigest: string;
  expiresAt?: number;
}
