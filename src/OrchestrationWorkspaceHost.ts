import {
  createWorkspaceNativeDispatcher,
  readNativeDispatchBinding,
  type WorkspaceNativeTickContext,
} from "./OrchestrationNativeDispatch.js";
import type { run } from "./run.js";
import type { WorkspaceNativeLifecycleHost } from "./OrchestrationNativePublication.js";
import type {
  WorkspaceConfiguration,
  WorkspaceDiscoverySource,
} from "./OrchestrationWorkspaceContract.js";
import {
  evaluateOrchestrationFocus,
  prioritizeOrchestrationProjects,
} from "./OrchestrationFocus.js";
import {
  createOrchestrationDiscoveryAdapter,
  createOrchestrationAdoReadTransport,
  getOrchestrationNativeScopeReadiness,
  type OrchestrationDiscoveryTransport,
} from "./OrchestrationDiscovery.js";
import {
  createConfiguredDevsquadProposalPlanner,
  createOrchestrationLocalExecutionRecorder,
  createOrchestrationNativeTick,
} from "./OrchestrationNativeHost.js";
import {
  createOrchestrationProposalQueue,
  OrchestrationProposalBlockedError,
  priorProposalExecutionHold,
  type OrchestrationIntakeStore,
} from "./OrchestrationProposal.js";
import {
  createGithubWorkflow,
  githubWorkflowTransport,
  type GithubWorkflowTransport,
} from "./OrchestrationGithubWorkflow.js";
import { adoReadinessTransport } from "./OrchestrationPrReadinessWorker.js";
import {
  deliveryCapacity,
  releaseTerminalDeliveries,
  type DeliveryPullRequestState,
} from "./OrchestrationActiveDeliveries.js";
import { z } from "zod";
import { noSandbox } from "./sandboxes/no-sandbox.js";
import { createOrchestrationAzureCliReadTransport } from "./OrchestrationAzureCliTransport.js";
import { digest } from "./MultiProjectProtocol.js";
import type { OrchestrationProposal } from "./OrchestrationProposal.js";
import type { OrchestrationDiscoveredItem } from "./OrchestrationDiscovery.js";
import { retainedGithubWorkflowAdmission } from "./OrchestrationWorkflowContract.js";
import {
  runWorkspacePrWorker,
  type NativePrObserver,
} from "./OrchestrationPrWorker.js";
import {
  runWorkspacePrRiskLane,
  type PrRiskLaneOptions,
} from "./OrchestrationPrRiskLane.js";
import {
  probeCopilotModelAvailability,
  unknownModelAvailability,
  type CopilotModelAvailabilityStatus,
  type CopilotModelListingCause,
} from "./CopilotModelAvailability.js";

export interface WorkspaceModelAvailability {
  cause: CopilotModelListingCause;
  listedCount: number;
  /** The listing's coverage of organization model policy is not established. */
  policyCoverage: "unverified";
  models: {
    stage: WorkspaceConfiguration["runtime"]["phaseDefinitions"][number]["stage"];
    modelId: string;
    status: CopilotModelAvailabilityStatus;
  }[];
}

/**
 * Reports each phase model passed to workers against the installed CLI's own
 * listing. Only explicit live validation requests a listing; results never
 * block readiness.
 */
export async function inspectWorkspaceModelAvailability(
  configuration: WorkspaceConfiguration,
  live: boolean,
  probe: typeof probeCopilotModelAvailability = probeCopilotModelAvailability,
): Promise<WorkspaceModelAvailability> {
  const configured = configuration.runtime.phaseDefinitions.map(
    (definition) => ({
      stage: definition.stage,
      modelId: definition.model.id,
    }),
  );
  const modelIds = configured.map((model) => model.modelId);
  let report;
  if (!live) report = unknownModelAvailability(modelIds, "not-requested");
  else if (!modelIds.length)
    report = unknownModelAvailability(modelIds, "not-requested");
  else if (configuration.runtime.command !== "copilot")
    report = unknownModelAvailability(modelIds, "unsupported-command");
  else
    try {
      // Own budget: a slow listing must not consume the caller's validation deadline.
      report = await probe({
        modelIds,
        signal: AbortSignal.timeout(60_000),
        timeoutMs: 30_000,
      });
    } catch {
      report = unknownModelAvailability(modelIds, "launch-failed");
    }
  const statuses = new Map(
    report.models.map((model) => [model.modelId, model.status]),
  );
  return {
    cause: report.cause,
    listedCount: report.listedCount,
    policyCoverage: "unverified",
    models: configured.map((model) => ({
      ...model,
      status: statuses.get(model.modelId) ?? "unknown",
    })),
  };
}

export function workspaceProposalPolicyDecision(
  configuration: WorkspaceConfiguration,
  item: OrchestrationDiscoveredItem,
  proposal: OrchestrationProposal,
) {
  const policy = configuration.runtime.proposalPolicy;
  if (
    configuration.discovery.find((source) => source.id === item.sourceId)
      ?.workflow
  )
    return undefined;
  const rule = policy?.rules.find((rule) => rule.sourceId === item.sourceId);
  const templates = configuration.taskTemplates.filter(
    (task) => task.projectId === item.projectId,
  );
  const template = templates[0];
  if (
    !policy ||
    !rule ||
    !template ||
    templates.length !== 1 ||
    configuration.discovery.find((source) => source.id === item.sourceId)
      ?.projectId !== item.projectId ||
    proposal.source.sourceId !== item.sourceId ||
    proposal.source.id !== item.id ||
    proposal.source.projectId !== item.projectId ||
    !proposal.artifacts ||
    template.id !== rule.taskTemplateId ||
    configuration.runtime.executionTrust !== "trusted-local" ||
    !configuration.runtime.executionControls ||
    configuration.focus.mode !== "execute" ||
    !(["discover", "investigate", "implement"] as const).every(
      (action) =>
        evaluateOrchestrationFocus(configuration.focus, {
          projectId: item.projectId,
          action,
          ...item.scope,
        }).allowed,
    ) ||
    item.kind === "pull-request" ||
    rule?.needsInputTerms?.some((term) =>
      `${item.title}\n${item.body}`.toLowerCase().includes(term.toLowerCase()),
    ) ||
    (item.labels ?? []).some((label) =>
      /^(needs-human|needs-input|do-not-autofix|critical|security|breaking-change)$/i.test(
        label,
      ),
    ) ||
    proposal.configurationRevision !== configuration.revision ||
    proposal.sourceRevision !== item.revision ||
    digest(proposal.artifacts?.acceptance) !==
      digest(
        template.acceptance.map((check) => ({
          criterion: `Trusted host check ${check.label} must pass`,
          verification: `Run configured host check: ${check.command}`,
        })),
      )
  )
    return undefined;
  return { policyDigest: digest(policy), templateDigest: digest(template) };
}

const azureCliTransports = new Map<string, OrchestrationDiscoveryTransport>();

export function workspaceDiscoveryTransport(
  source: WorkspaceDiscoverySource,
): OrchestrationDiscoveryTransport | undefined {
  if (
    source.hub.kind === "ado" &&
    source.authentication?.kind === "azure-cli"
  ) {
    const identity = source.authentication.expectedIdentity.toLowerCase();
    let transport = azureCliTransports.get(identity);
    if (!transport) {
      transport = createOrchestrationAzureCliReadTransport(
        source.authentication,
      );
      azureCliTransports.set(identity, transport);
    }
    return transport;
  }
  if (source.hub.kind === "ado" && process.env.AZURE_DEVOPS_EXT_PAT)
    return createOrchestrationAdoReadTransport({
      kind: "pat",
      token: process.env.AZURE_DEVOPS_EXT_PAT,
    });
  return undefined;
}

export function workspaceScopeDiagnostics(
  configuration: WorkspaceConfiguration,
): string[] {
  return getOrchestrationNativeScopeReadiness({
    focus: configuration.focus,
    discovery: configuration.discovery.filter(
      (source) => discoveryReadPolicy(configuration, source).allowed,
    ),
  }).diagnostics;
}

const discoveryReadPolicy = (
  configuration: WorkspaceConfiguration,
  source: WorkspaceDiscoverySource,
) => {
  const {
    team: _team,
    iteration: _iteration,
    query: _query,
    ...focus
  } = configuration.focus;
  // Only provider-filtered preparatory reads: the native adapter must independently verify each item's scope.
  return evaluateOrchestrationFocus(focus, {
    projectId: source.projectId,
    action: "discover",
  });
};

const readyDiscoverySources = (configuration: WorkspaceConfiguration) => {
  const readiness = getOrchestrationNativeScopeReadiness(configuration);
  return configuration.discovery.filter(
    (source) =>
      discoveryReadPolicy(configuration, source).allowed &&
      readiness.sources.some(
        (scope) => scope.sourceId === source.id && scope.supported,
      ),
  );
};

export function configuredWorkspacePlanner(
  configuration: WorkspaceConfiguration,
  transport: (
    source: WorkspaceDiscoverySource,
  ) =>
    | OrchestrationDiscoveryTransport
    | undefined = workspaceDiscoveryTransport,
  store?: OrchestrationIntakeStore,
  invoke?: typeof run,
) {
  const discovery = readyDiscoverySources(configuration);
  const projectIds = new Set(discovery.map((source) => source.projectId));
  return createConfiguredDevsquadProposalPlanner({
    store,
    configuration: {
      ...configuration,
      discovery,
      projects: configuration.projects.filter((project) =>
        projectIds.has(project.id),
      ),
    },
    tasks: configuration.taskTemplates.filter((task) =>
      projectIds.has(task.projectId),
    ),
    evaluateFocus: evaluateOrchestrationFocus,
    workflowAdmission: store
      ? retainedGithubWorkflowAdmission(configuration, store)
      : undefined,
    transport,
    invoke,
    ...(configuration.runtime.executionTrust === "trusted-local"
      ? {
          sandbox: () => noSandbox(),
          ...(store
            ? {
                recordLocalExecution: createOrchestrationLocalExecutionRecorder(
                  {
                    store,
                    namespace: configuration.id,
                    configurationRevision: configuration.revision,
                  },
                ),
              }
            : {}),
        }
      : {}),
  });
}

export async function inspectWorkspaceReadiness(
  configuration: WorkspaceConfiguration,
  signal: AbortSignal,
  live = false,
  store?: OrchestrationIntakeStore,
  probeModels?: typeof probeCopilotModelAvailability,
) {
  const native = await configuredWorkspacePlanner(
    configuration,
    workspaceDiscoveryTransport,
    store,
  ).preflight(signal);
  const diagnostics = workspaceScopeDiagnostics(configuration);
  const scopeReadiness = getOrchestrationNativeScopeReadiness(configuration);
  const sources: {
    sourceId: string;
    status: "configured" | "ready" | "blocked";
    diagnostic: string;
  }[] = [];
  for (const source of configuration.discovery) {
    const policy = discoveryReadPolicy(configuration, source);
    const scope = scopeReadiness.sources.find(
      (value) => value.sourceId === source.id,
    )!;
    if (!scope.supported || !policy.allowed) {
      sources.push({
        sourceId: source.id,
        status: "blocked",
        diagnostic: !policy.allowed
          ? policy.reason
          : scope.diagnostics.join("; "),
      });
      continue;
    }
    if (
      source.hub.kind === "ado" &&
      !source.authentication &&
      !process.env.AZURE_DEVOPS_EXT_PAT
    ) {
      sources.push({
        sourceId: source.id,
        status: "blocked",
        diagnostic:
          "ADO read transport requires host-only AZURE_DEVOPS_EXT_PAT, explicit identity-bound Azure CLI authentication, or an injected trusted transport",
      });
      continue;
    }
    if (!live) {
      sources.push({
        sourceId: source.id,
        status: "configured",
        diagnostic:
          "Explicit source configured; remote access has not been verified",
      });
      continue;
    }
    try {
      await createOrchestrationDiscoveryAdapter(
        source,
        workspaceDiscoveryTransport(source),
        configuration.focus,
      ).preflight(signal);
      sources.push({
        sourceId: source.id,
        status: "ready",
        diagnostic:
          "Registered repository read access verified; item scope, worker execution and writes remain unverified",
      });
    } catch {
      signal.throwIfAborted();
      sources.push({
        sourceId: source.id,
        status: "blocked",
        diagnostic:
          "Scoped remote read access could not be verified; inspect host authentication and source selection",
      });
    }
  }
  const models = await inspectWorkspaceModelAvailability(
    configuration,
    live,
    probeModels,
  );
  return {
    native,
    models,
    sources,
    diagnostics,
    evaluatedSources: sources.length,
    liveReadSources: live
      ? sources.filter((source) => source.status === "ready").length
      : 0,
    liveExecutionVerified: false,
  };
}

/** GET-only PR state for delivery release; anything ambiguous throws. */
export async function readDeliveryPullRequestState(
  configuration: WorkspaceConfiguration,
  transport: (
    source: WorkspaceDiscoverySource,
  ) => OrchestrationDiscoveryTransport | undefined,
  github: GithubWorkflowTransport | undefined,
  proposal: OrchestrationProposal,
  pullRequest: number,
  signal: AbortSignal,
): Promise<DeliveryPullRequestState> {
  const source = configuration.discovery.find(
    (value) =>
      value.id === proposal.source.sourceId &&
      value.projectId === proposal.source.projectId,
  );
  if (source?.hub.kind === "github") {
    if (source.authentication?.kind !== "github-cli")
      throw new Error("PR state requires the exact GitHub source account");
    const pr = z
      .object({ state: z.enum(["open", "closed"]), merged: z.boolean() })
      .parse(
        await (github ?? githubWorkflowTransport)(
          `repos/${source.hub.repository}/pulls/${pullRequest}`,
          "GET",
          undefined,
          signal,
          source.authentication,
        ),
      );
    if (pr.merged) return "merged";
    return pr.state;
  }
  if (source?.hub.kind === "ado") {
    const ado = transport(source);
    if (!ado) throw new Error("ADO PR state transport unavailable");
    const pr = z
      .object({ status: z.enum(["active", "completed", "abandoned"]) })
      .parse(
        await adoReadinessTransport(ado)(
          `https://dev.azure.com/${encodeURIComponent(source.hub.organization)}/${encodeURIComponent(source.hub.project)}/_apis/git/repositories/${encodeURIComponent(source.hub.repository)}/pullrequests/${pullRequest}?api-version=7.1`,
          signal,
        ),
      );
    return pr.status === "active"
      ? "open"
      : pr.status === "completed"
        ? "merged"
        : "closed";
  }
  throw new Error("PR state source unavailable");
}

export function createWorkspaceNativeTick(
  options: {
    transport?: (
      source: WorkspaceDiscoverySource,
    ) => OrchestrationDiscoveryTransport | undefined;
    /** Trusted test/embedding seam; public CLI uses the actual installed runner. */
    invoke?: typeof run;
    githubWorkflowTransport?: GithubWorkflowTransport;
    lifecycleHost?: WorkspaceNativeLifecycleHost;
    prObserver?: NativePrObserver;
    prPush?: (
      revision: string,
      branch: string,
      signal: AbortSignal,
    ) => Promise<void>;
    /** Trusted seam for the #91 risk-evidence lane; `false` disables it. */
    prRiskLane?: false | Omit<PrRiskLaneOptions, "done" | "github">;
  } = {},
) {
  return async (context: WorkspaceNativeTickContext) => {
    const { configuration, signal } = context;
    const transport = options.transport ?? workspaceDiscoveryTransport;
    const workflow = createGithubWorkflow({
      configuration,
      store: context.store,
      transport: options.githubWorkflowTransport,
      discoveryTransport: transport,
    });
    const dispatcher = createWorkspaceNativeDispatcher({
      context,
      transport,
      invoke: options.invoke,
      workflow,
      lifecycleHost: options.lifecycleHost,
    });
    const retained = dispatcher.summaries();
    const diagnostics = [
      ...(!configuration.projects.length ? ["No repositories registered"] : []),
      ...(!configuration.focus.projectIds.length
        ? ["No focused repositories selected"]
        : []),
      ...(!configuration.discovery.length
        ? ["No explicit discovery sources configured"]
        : []),
    ];
    if (diagnostics.length)
      return {
        status: "blocked",
        evaluatedSources: 0,
        proposals: [],
        lifecycles: retained,
        diagnostics,
      };
    const order = prioritizeOrchestrationProjects(
      configuration.focus,
      configuration.projects.map((project) => project.id),
    );
    diagnostics.push(...workspaceScopeDiagnostics(configuration));
    const selected = readyDiscoverySources(configuration).sort(
      (a, b) =>
        order.indexOf(a.projectId) - order.indexOf(b.projectId) ||
        a.id.localeCompare(b.id),
    );
    if (!selected.length)
      return {
        status: "blocked",
        evaluatedSources: 0,
        proposals: [],
        lifecycles: retained,
        diagnostics: [
          ...diagnostics,
          "No supported discovery source has an active exact discover grant",
        ],
      };
    if (configuration.focus.mode === "execute") {
      const admitted = createOrchestrationProposalQueue({
        store: context.store,
        namespace: configuration.id,
      })
        .list()
        .map((entry) => entry.proposal);
      diagnostics.push(
        ...(await releaseTerminalDeliveries({
          store: context.store,
          namespace: configuration.id,
          focus: configuration.focus,
          proposals: admitted,
          pullRequest: (id) =>
            retained
              .find((lifecycle) => lifecycle.proposalId === id)
              ?.tasks.find((task) => task.pullRequest)?.pullRequest,
          readState: (proposal, pullRequest, abort) =>
            readDeliveryPullRequestState(
              configuration,
              transport,
              options.githubWorkflowTransport,
              proposal,
              pullRequest,
              abort,
            ),
          signal,
        })),
      );
    }
    if (configuration.focus.mode === "execute") {
      const followup = retained.find(
        (lifecycle) =>
          !lifecycle.released &&
          lifecycle.tasks.some(
            (task) =>
              task.pullRequest &&
              configuration.runtime.changeRequests?.some(
                (rule) =>
                  rule.followup?.pullRequests.includes(task.pullRequest!) &&
                  rule.sourceId ===
                    readNativeDispatchBinding(
                      context.store,
                      configuration.id,
                      lifecycle.proposalId,
                    ).proposal.source.sourceId,
              ),
          ),
      );
      if (followup) {
        const worker = runWorkspacePrWorker(context, followup.proposalId, {
          github: options.githubWorkflowTransport,
          invoke: options.invoke,
          observe: options.prObserver,
          push: options.prPush,
        });
        const pullRequest = followup.tasks.find(
          (task) => task.pullRequest,
        )?.pullRequest;
        // Evidence-only lane beside the worker; the worker never awaits it.
        const lane =
          options.prRiskLane === false || !pullRequest
            ? Promise.resolve([] as string[])
            : runWorkspacePrRiskLane(
                context,
                followup.proposalId,
                pullRequest,
                {
                  done: worker,
                  github: options.githubWorkflowTransport,
                  ...options.prRiskLane,
                },
              ).catch(() => [
                `PR #${pullRequest}: risk evidence lane failed; no risk recorded`,
              ]);
        let result: Awaited<typeof worker>;
        try {
          result = await worker;
        } finally {
          diagnostics.push(...(await lane));
        }
        return {
          status:
            result.state === "blocked"
              ? ("blocked" as const)
              : ("running" as const),
          evaluatedSources: 1,
          proposals: [],
          lifecycles: dispatcher.summaries(),
          diagnostics,
          readiness: null,
          postPublication: result,
        };
      }
    }
    const planner = configuredWorkspacePlanner(
      configuration,
      transport,
      context.store,
      options.invoke,
    );
    const readiness =
      configuration.focus.mode === "observe"
        ? null
        : await planner.preflight(signal);
    if (readiness && !readiness.executionReady)
      diagnostics.push(...readiness.diagnostics);
    const queue = createOrchestrationProposalQueue({
      store: context.store,
      namespace: configuration.id,
    });
    if (configuration.focus.mode === "execute")
      for (const { proposal } of queue.list()) {
        if (
          proposal.status !== "superseded" ||
          proposal.configurationRevision !== configuration.revision ||
          !workflow.enabled(proposal)
        )
          continue;
        try {
          await workflow.reconcilePublishedPlan(proposal, signal);
        } catch {
          signal.throwIfAborted();
          diagnostics.push(
            `Proposal ${proposal.id}: retained published-plan compatibility could not be verified; existing uncertainty holds preserved`,
          );
        }
      }
    if (configuration.focus.mode === "execute")
      for (const { proposal } of queue.list()) {
        if (
          proposal.status !== "ready" ||
          !workflow.enabled(proposal) ||
          proposal.configurationRevision !== configuration.revision ||
          priorProposalExecutionHold(
            proposal,
            queue.list().map((entry) => entry.proposal),
            { configuration, store: context.store },
          )
        )
          continue;
        try {
          await workflow.ready(proposal, signal);
        } catch (error) {
          signal.throwIfAborted();
          const diagnostic = workflow.syncFailure(proposal, error);
          diagnostics.push(
            `Proposal ${proposal.id}: ${diagnostic}; no approval inferred`,
          );
        }
      }
    if (
      configuration.focus.mode === "execute" &&
      readiness?.executionReady &&
      dispatcher.available
    ) {
      diagnostics.push(...(await dispatcher.recover(signal)));
    }
    const tick = createOrchestrationNativeTick({
      evaluateFocus: evaluateOrchestrationFocus,
      transport,
      ...(configuration.runtime.proposalPolicy
        ? {
            policyDecision: (item, proposal) =>
              workspaceProposalPolicyDecision(configuration, item, proposal),
          }
        : {}),
      // Missing capabilities must not consume implementation or planning reservations.
      planner: readiness?.executionReady
        ? async (item, config, abort) => {
            const proposal = queue
              .list()
              .find(
                ({ proposal }) =>
                  proposal.source.sourceId === item.sourceId &&
                  proposal.source.id === item.id &&
                  proposal.configurationRevision === config.revision &&
                  proposal.sourceRevision === item.revision,
              )?.proposal;
            if (proposal && workflow.enabled(proposal)) {
              try {
                await workflow.stage(
                  proposal,
                  "orchestration-planning",
                  "planning",
                  abort,
                );
              } catch (error) {
                abort.throwIfAborted();
                const diagnostic = workflow.syncFailure(proposal, error);
                throw new OrchestrationProposalBlockedError(
                  `GitHub planning stage synchronization failed or is uncertain; no worker launched${diagnostic.includes("publish-item") ? `: ${diagnostic}` : ""}`,
                );
              }
            }
            return planner.plan(item, config, abort);
          }
        : undefined,
      dispatch:
        readiness?.executionReady && dispatcher.available
          ? async (item, proposal, _context, signal) => {
              if (workflow.enabled(proposal)) {
                await workflow.assertApproved(proposal, signal);
                await workflow.stage(
                  proposal,
                  "orchestration-implementing",
                  "initial-implementation",
                  signal,
                );
              }
              return dispatcher.dispatch(item, proposal, signal);
            }
          : undefined,
    });
    const result = await tick({
      ...context,
      configuration: { ...configuration, discovery: selected },
    });
    diagnostics.push(...result.diagnostics);
    for (const { proposal } of result.proposals) {
      if (
        proposal.status !== "unknown" ||
        proposal.planningSettlement ||
        proposal.configurationRevision !== configuration.revision ||
        !workflow.enabled(proposal)
      )
        continue;
      try {
        await workflow.blocked(
          proposal,
          proposal.diagnostic ??
            "Worker outcome is unresolved; retained evidence must be reconciled before any retry.",
          signal,
        );
      } catch {
        signal.throwIfAborted();
        workflow.syncFailure(proposal);
        diagnostics.push(
          `Proposal ${proposal.id}: blocked-status synchronization failed or is uncertain; no retry authorized`,
        );
      }
    }
    if (
      result.proposals.some(({ proposal }) =>
        ["unknown", "dispatching", "planning"].includes(proposal.status),
      )
    ) {
      diagnostics.push(
        "Unresolved proposal outcome retained: inspect canonical operation/lifecycle evidence; automatic dispatch retry is suppressed.",
      );
    }
    const lifecycles = dispatcher.summaries();
    if (
      lifecycles.some(
        (run) =>
          !run.released &&
          run.tasks.some((task) => task.status !== "completed"),
      )
    ) {
      diagnostics.push(
        "Native lifecycle is admitted, not complete: inspect retained task state; independent proof, acceptance and publication gates remain enforced.",
      );
    }
    return {
      status:
        readiness && !readiness.executionReady
          ? "blocked"
          : diagnostics.length
            ? "partial"
            : "observed",
      evaluatedSources: selected.length,
      proposals: result.proposals.map(({ proposal }) => ({
        id: proposal.id,
        status: proposal.status,
        ...(proposal.diagnostic !== undefined
          ? { diagnostic: proposal.diagnostic }
          : {}),
      })),
      lifecycles,
      deliveryCapacity: (({ max, active, queued }) => ({
        max,
        active,
        queued,
      }))(
        deliveryCapacity(
          context.store,
          configuration.id,
          configuration.focus,
          result.proposals.map(({ proposal }) => proposal),
        ),
      ),
      diagnostics: [...new Set(diagnostics)],
      ...(readiness ? { readiness } : {}),
    };
  };
}

export const runWorkspaceNativeTick = createWorkspaceNativeTick();
