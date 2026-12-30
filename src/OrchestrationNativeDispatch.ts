import path from "node:path";
import { realpathSync } from "node:fs";
import { z } from "zod";
import type { run } from "./run.js";
import { copilotModelObservationSchema } from "./OrchestrationCopilotUsage.js";
import type { WorkspaceStore } from "./OrchestrationWorkspaceContract.js";
import type { LocalOrchestrationTickContext } from "./LocalOrchestrationService.js";
import type {
  WorkspaceConfiguration,
  WorkspaceDiscoverySource,
} from "./OrchestrationWorkspaceContract.js";
import {
  digest,
  humanStop,
  parseOrchestrationCatalog,
  parseOrchestrationTasks,
  publicationReadinessKey,
  taskKey,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import { MultiProjectJournal } from "./MultiProjectJournal.js";
import {
  runMultiProjectOrchestrationPass,
  type MultiProjectHost,
  type OrchestrationHostRunContext,
} from "./MultiProjectOrchestrator.js";
import {
  createOrchestrationChangeRequestRegistrar,
  createOrchestrationChangeRequestResumability,
  type CoworkOrchestrationFactoryOptions,
} from "./MultiProjectCoworkFactory.js";
import {
  nativePublicationGate,
  type WorkspaceNativeLifecycleHost,
} from "./OrchestrationNativePublication.js";
import { createNativeChangeRequestPublisher } from "./OrchestrationNativePublisher.js";
import {
  createDevsquadOrchestrationWorker,
  resolveOrchestrationGitRevision,
} from "./MultiProjectWorker.js";
import {
  createOrchestrationLocalExecutionRecorder,
  createOrchestrationNativeSetup,
  createOrchestrationProposalTask,
} from "./OrchestrationNativeHost.js";
import {
  createOrchestrationDiscoveryAdapter,
  type OrchestrationDiscoveryTransport,
  type OrchestrationDiscoveredItem,
} from "./OrchestrationDiscovery.js";
import {
  createOrchestrationProposalQueue,
  parseOrchestrationProposal,
  priorProposalExecutionHold,
  retainedImplementationAllowsContinuation,
  implementationRetentionKey,
  type OrchestrationProposal,
} from "./OrchestrationProposal.js";
import { evaluateOrchestrationFocus } from "./OrchestrationFocus.js";
import { validateWorkspaceRepositories } from "./OrchestrationWorkspaceRepositories.js";
import { noSandbox } from "./sandboxes/no-sandbox.js";
import {
  nativeValidationKey,
  readNativeLocalValidation,
  runNativeLocalValidation,
} from "./OrchestrationNativeValidation.js";
import type { createGithubWorkflow } from "./OrchestrationGithubWorkflow.js";
import { retainedGithubWorkflowAdmission } from "./OrchestrationWorkflowContract.js";
import {
  nativeReviewKey,
  readNativeReviewRecord,
  runNativeReviewLoop,
  expiredUnadmittedNativeFix,
  hasCleanInitialReviewEvidence,
} from "./OrchestrationNativeReview.js";
import {
  createIssueLimits,
  nativeIssueIdentity,
  issueLimitsKey,
  issueLimitsRecordSchema,
  issueUsageSchema,
} from "./OrchestrationIssueLimits.js";
import { readDeliveryRelease } from "./OrchestrationActiveDeliveries.js";

export type WorkspaceNativeTickContext =
  LocalOrchestrationTickContext<WorkspaceConfiguration> & {
    /** Supplied by the public CLI from its canonical workspace store, not hub text. */
    journalPath?: string;
  };
const indexKey = (id: string) => `native-dispatch-index/${digest(id)}`;
export const modelObservationKey = (
  namespace: string,
  invocation: string,
  requestDigest: string,
) => `native-local-model/${digest([namespace, invocation, requestDigest])}`;

/** Host model telemetry for one exact trusted-local launch, or undefined. */
export function readNativeLaunchModelObservation(
  store: Pick<WorkspaceStore, "read">,
  binding: {
    namespace: string;
    configurationRevision: number;
    projectId: string;
    taskId: string;
    invocation: string;
    intent: string;
    requestDigest: string;
    stage: "implement" | "fix" | "review";
  },
) {
  const { invocation, intent, requestDigest, stage } = binding;
  const launch = z
    .object({
      trust: z.literal("trusted-local"),
      backendAttested: z.literal(false),
      invocation: z.literal(invocation),
      intent: z.literal(intent),
      requestDigest: z.literal(requestDigest),
      stage: z.literal(stage),
      outcome:
        stage === "review"
          ? z.enum(["completed", "failed", "unknown"])
          : z.literal("completed"),
      projectId: z.literal(binding.projectId),
      taskId: z.literal(binding.taskId),
      configurationRevision: z.literal(binding.configurationRevision),
    })
    .safeParse(
      store.read(`local-execution/${digest([binding.namespace, invocation])}`)
        .value,
    );
  if (!launch.success) return undefined;
  const observation = copilotModelObservationSchema.safeParse(
    store.read(
      modelObservationKey(binding.namespace, invocation, requestDigest),
    ).value,
  );
  return observation.success ? observation.data : undefined;
}
const retainedSchema = z.strictObject({
  schemaVersion: z.literal(1),
  proposal: z.unknown(),
  template: z.unknown(),
  catalog: z.unknown(),
});
const indexSchema = z.array(retainedSchema).max(200);
const bindingFor = (proposal: OrchestrationProposal, template: unknown) => ({
  proposalId: proposal.id,
  proposalDigest: proposal.digest,
  sourceRevision: proposal.sourceRevision,
  configurationRevision: proposal.configurationRevision,
  source: proposal.source,
  artifacts: proposal.artifacts,
  ...(proposal.approval ? { approval: proposal.approval } : {}),
  ...(proposal.policyDecision
    ? { policyDecision: proposal.policyDecision }
    : {}),
  template,
});
function approved(proposal: OrchestrationProposal) {
  const decision = proposal.approval ?? proposal.policyDecision;
  if (
    !proposal.artifacts ||
    !proposal.digest ||
    proposal.digest !==
      digest(
        JSON.stringify({
          id: proposal.id,
          sourceRevision: proposal.sourceRevision,
          configurationRevision: proposal.configurationRevision,
          artifacts: proposal.artifacts,
        }),
      ) ||
    proposal.sourceRevision !== proposal.source.revision ||
    decision?.proposalDigest !== proposal.digest ||
    decision.sourceRevision !== proposal.sourceRevision ||
    decision.configurationRevision !== proposal.configurationRevision ||
    !["approved", "dispatching", "dispatched", "unknown"].includes(
      proposal.status,
    )
  )
    throw new Error(
      "Native implementation requires an exact approved proposal",
    );
  if (proposal.source.kind === "pull-request")
    throw new Error(
      "Native implementation requires an issue or work-item source",
    );
  return proposal.artifacts;
}

/** Rehydrate the same approved catalog for dispatch and host-only recovery. */
export function readNativeDispatchBinding(
  store: Pick<WorkspaceNativeTickContext["store"], "read">,
  namespace: string,
  id: string,
) {
  const record = indexSchema
    .parse(store.read(indexKey(namespace)).value ?? [])
    .find((entry) => parseOrchestrationProposal(entry.proposal).id === id);
  if (!record) throw new Error("Native lifecycle binding is missing");
  const proposal = parseOrchestrationProposal(record.proposal);
  const template = parseOrchestrationTasks([record.template])[0]!;
  approved(proposal);
  if (proposal.id !== id) throw new Error("Native lifecycle identity mismatch");
  const binding = bindingFor(proposal, template);
  const cause = {
    recordKey: `native-proposal:${digest(binding)}`,
    recordVersion: 1,
    recordDigest: digest(binding),
  };
  const catalog = parseOrchestrationCatalog(record.catalog);
  const task = catalog.tasks[0];
  if (
    catalog.id !== `native-${digest([namespace, id]).slice(0, 32)}` ||
    catalog.tasks.length !== 1 ||
    catalog.projects.length !== 1 ||
    !task ||
    digest(task) !==
      digest(
        parseOrchestrationTasks([
          {
            ...createOrchestrationProposalTask(
              template,
              proposal.source,
              proposal.configurationRevision,
            ),
            sourceItem: {
              provider:
                proposal.source.kind === "issue" ? "github" : "azure-devops",
              id: proposal.source.id,
              url: proposal.source.url,
              cause,
            },
          },
        ])[0],
      )
  )
    throw new Error("Native lifecycle catalog binding mismatch");
  return { proposal, template, binding, cause, catalog, task };
}

export function retainedNativeReservationContinuation(
  store: Pick<WorkspaceNativeTickContext["store"], "read">,
  configuration: WorkspaceConfiguration,
  proposal: OrchestrationProposal,
  journal: MultiProjectJournal,
  reservation: ReturnType<MultiProjectJournal["allReservations"]>[number],
): string | null {
  const prior = indexSchema
    .parse(store.read(indexKey(configuration.id)).value ?? [])
    .map((record) => parseOrchestrationProposal(record.proposal))
    .find(
      (candidate) =>
        candidate.id !== proposal.id &&
        candidate.source.sourceId === proposal.source.sourceId &&
        candidate.source.projectId === proposal.source.projectId &&
        candidate.source.id === proposal.source.id &&
        `native-${digest([configuration.id, candidate.id]).slice(0, 32)}` ===
          reservation.run,
    );
  if (
    !prior ||
    !proposal.approval ||
    !retainedImplementationAllowsContinuation(prior, proposal, {
      configuration,
      store,
    })
  )
    return null;
  const { task } = readNativeDispatchBinding(store, configuration.id, prior.id);
  if (taskKey(task) !== reservation.key) return null;
  const key = implementationRetentionKey(configuration.id, prior.id);
  const retained = z
    .object({
      journalStateDigest: z.string(),
      evidence: z.object({
        launchKey: z.string(),
        launchVersion: z.number().int().positive(),
        launchDigest: z.string(),
      }),
    })
    .safeParse(store.read(key).value);
  if (!retained.success) return null;
  const state = journal
    .states(reservation.run)
    .find((state) => state.key === reservation.key);
  const launch = store.read(retained.data.evidence.launchKey);
  if (
    !state ||
    state.status !== "unknown" ||
    state.stage !== "implement" ||
    digest(state) !== retained.data.journalStateDigest ||
    launch.version !== retained.data.evidence.launchVersion ||
    digest(launch.value) !== retained.data.evidence.launchDigest
  )
    return null;
  return `retained-partial-effects:${key}:${digest(store.read(key).value)}`;
}

/** Host-only bridge. A dispatch receipt acknowledges admission, never completion. */
export function createWorkspaceNativeDispatcher(options: {
  context: WorkspaceNativeTickContext;
  transport: (
    source: WorkspaceDiscoverySource,
  ) => OrchestrationDiscoveryTransport | undefined;
  invoke?: typeof run;
  workflow?: ReturnType<typeof createGithubWorkflow>;
  lifecycleHost?: WorkspaceNativeLifecycleHost;
}) {
  const { context } = options;
  const { configuration, store } = context;
  const guards = store.guards?.() ?? [];
  const available =
    !!context.journalPath &&
    path.isAbsolute(context.journalPath) &&
    guards.some((g) => g.key.startsWith("service-owner/")) &&
    guards.some((g) => g.key.startsWith("service-control/")) &&
    guards.some((g) => g.key === "workspace:configuration");
  const write = (key: string, value: unknown, kind: string) => {
    const previous = store.read(key);
    if (
      !store.compareAndSwap(key, previous.version, value, {
        kind,
        at: new Date().toISOString(),
      })
    )
      throw new Error("Native lifecycle evidence conflict");
  };
  const records = () =>
    indexSchema.parse(store.read(indexKey(configuration.id)).value ?? []);
  const ids = () =>
    records().map((record) => parseOrchestrationProposal(record.proposal).id);
  const setup = createOrchestrationNativeSetup(configuration.runtime);
  const queue = createOrchestrationProposalQueue({
    store,
    namespace: configuration.id,
  });
  const read = (id: string) =>
    readNativeDispatchBinding(store, configuration.id, id);
  const advance = async (id: string, signal: AbortSignal) => {
    if (!available)
      throw new Error("Native dispatch requires the fenced same-file journal");
    if (readDeliveryRelease(store, configuration.id, id))
      throw new Error("Native delivery was released; no further effects");
    const retained = read(id);
    const { proposal, template, binding, cause, catalog, task } = retained;
    const project = catalog.projects[0]!;
    const currentSource = configuration.discovery.find(
      (source) =>
        source.id === proposal.source.sourceId &&
        source.projectId === project.id,
    );
    let observedCurrent = false;
    const assertCurrent = async () => {
      if (
        configuration.discovery.find(
          (source) => source.id === proposal.source.sourceId,
        )?.workflow
      ) {
        if (!options.workflow)
          throw new Error("GitHub workflow approval verifier is unavailable");
        await options.workflow.assertApproved(proposal, signal);
      }
      signal.throwIfAborted();
      const current = queue.get(id).proposal;
      const policy = configuration.runtime.proposalPolicy;
      const policyMatches =
        !proposal.policyDecision ||
        (policy &&
          digest(policy) === proposal.policyDecision.policyDigest &&
          digest(template) === proposal.policyDecision.templateDigest &&
          policy.rules.some(
            (rule) =>
              rule.sourceId === proposal.source.sourceId &&
              rule.taskTemplateId === template.id,
          ));
      if (
        configuration.revision !== proposal.configurationRevision ||
        configuration.runtime.executionTrust !== "trusted-local" ||
        !currentSource ||
        priorProposalExecutionHold(
          proposal,
          queue.list().map((entry) => entry.proposal),
          { configuration, store },
        ) ||
        !policyMatches ||
        !current ||
        !["approved", "dispatching", "dispatched", "unknown"].includes(
          current.status,
        ) ||
        digest(bindingFor(current, template)) !== digest(binding) ||
        digest(configuration.projects.find((p) => p.id === project.id)) !==
          digest(project) ||
        configuration.taskTemplates.filter((t) => t.projectId === project.id)
          .length !== 1 ||
        digest(
          configuration.taskTemplates.find((t) => t.projectId === project.id),
        ) !== digest(template)
      )
        throw new Error(
          "Native lifecycle approval, configuration or trust changed",
        );
      const item: OrchestrationDiscoveredItem =
        await createOrchestrationDiscoveryAdapter(
          currentSource,
          options.transport(currentSource),
          configuration.focus,
          retainedGithubWorkflowAdmission(configuration, context.store),
        ).refresh(proposal.source, signal);
      if (
        item.revision !== proposal.sourceRevision ||
        humanStop(template.labels) ||
        humanStop(item.labels ?? []) ||
        !evaluateOrchestrationFocus(configuration.focus, {
          projectId: project.id,
          action: "implement",
          ...item.scope,
        }).allowed
      )
        throw new Error(
          "Native lifecycle source or implementation scope changed",
        );
      if (
        validateWorkspaceRepositories({
          ...configuration,
          projects: [project],
        })[0]?.status !== "ready"
      )
        throw new Error(
          "Native lifecycle Git root/origin no longer matches registration",
        );
      observedCurrent = true;
      return item;
    };
    const assertObservedCurrent = async () => {
      signal.throwIfAborted();
      const current = queue.get(id).proposal;
      if (
        !observedCurrent ||
        !["approved", "dispatching", "dispatched"].includes(current.status) ||
        digest(bindingFor(current, template)) !== digest(binding) ||
        guards.some((guard) => {
          const held = store.read(guard.key);
          return (
            held.version !== guard.version ||
            digest(held.value) !== guard.valueDigest ||
            (guard.expiresAt !== undefined && guard.expiresAt <= Date.now())
          );
        })
      )
        throw new Error("Observed native authority is stale");
    };
    const execute = createDevsquadOrchestrationWorker({
      ...setup,
      recordModelObservation: (request, model) => {
        const key = modelObservationKey(
          configuration.id,
          request.invocation,
          digest(request),
        );
        if (
          !store.compareAndSwap(key, 0, model, {
            kind: "native-local-launch-model",
            at: new Date().toISOString(),
          })
        )
          throw new Error("Launch model record was not admitted");
      },
      authorizeCapability: async (request, capability, abort) => {
        await assertCurrent();
        return setup.authorizeCapability(request, capability, abort);
      },
      sandbox: () => noSandbox(),
      invoke: options.invoke,
      ...(configuration.runtime.issueLimits
        ? {
            issueBudget: createIssueLimits({
              store,
              namespace: configuration.id,
              issue: nativeIssueIdentity(project.hub, proposal.source.id),
              policy: configuration.runtime.issueLimits,
              historicalWork: queue
                .list()
                .some(
                  (entry) =>
                    (entry.item.projectId === project.id ||
                      entry.item.url.toLowerCase() ===
                        proposal.source.url.toLowerCase()) &&
                    entry.item.id === proposal.source.id &&
                    entry.proposal.configurationRevision <
                      configuration.revision,
                ),
            }),
          }
        : {}),
      recordLocalExecution: createOrchestrationLocalExecutionRecorder({
        store,
        namespace: configuration.id,
        configurationRevision: configuration.revision,
      }),
    });
    await assertCurrent();
    const journal = new MultiProjectJournal(
      context.journalPath!,
      Date.now,
      guards,
    );
    let resumeUnadmittedFix:
      | { recordDigest: string; invocation: string; proofDigest: string }
      | undefined;
    const unadmittedRepairProof = () => {
      const record = readNativeReviewRecord(
        store,
        nativeReviewKey(
          configuration.id,
          `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
        ),
      );
      const pending = expiredUnadmittedNativeFix(record);
      const policy = configuration.runtime.issueLimits;
      if (!record || !pending || !policy) return undefined;
      for (const guard of guards) {
        const held = store.read(guard.key);
        if (
          held.version !== guard.version ||
          digest(held.value) !== guard.valueDigest ||
          (guard.expiresAt !== undefined && guard.expiresAt <= Date.now())
        )
          return undefined;
      }
      const launch = store.read(
        `local-execution/${digest([configuration.id, pending.invocation])}`,
      );
      const ledger = store.read(
        issueLimitsKey(
          configuration.id,
          nativeIssueIdentity(project.hub, proposal.source.id),
        ),
      );
      const parsed = issueLimitsRecordSchema.safeParse(ledger.value);
      const plan = record.history.at(-2)!;
      const plannedLaunch = store.read(
        `local-execution/${digest([configuration.id, plan.invocation])}`,
      );
      const completedPlan = z
        .object({
          schemaVersion: z.literal(1),
          trust: z.literal("trusted-local"),
          backendAttested: z.literal(false),
          stage: z.literal("plan"),
          outcome: z.literal("completed"),
          invocation: z.literal(plan.invocation),
          intent: z.literal(plan.intent),
          requestDigest: z.literal(plan.requestDigest),
          configurationRevision: z.literal(configuration.revision),
          usage: issueUsageSchema.refine((usage) => usage.state === "complete"),
        })
        .safeParse(plannedLaunch.value);
      if (
        launch.version !== 0 ||
        launch.value !== null ||
        !parsed.success ||
        !parsed.data.historicalUsageKnown ||
        parsed.data.account !== policy.account ||
        parsed.data.issue !==
          nativeIssueIdentity(project.hub, proposal.source.id) ||
        parsed.data.invocations.some(
          (entry) =>
            entry.invocation === pending.invocation ||
            entry.state !== "settled" ||
            entry.usage?.state !== "complete",
        ) ||
        !parsed.data.invocations.some(
          (entry) =>
            entry.invocation === plan.invocation &&
            entry.stage === "plan" &&
            entry.requestDigest === plan.requestDigest,
        ) ||
        !completedPlan.success ||
        digest(completedPlan.data.usage) !==
          digest(
            parsed.data.invocations.find(
              (entry) => entry.invocation === plan.invocation,
            )?.usage ?? null,
          )
      )
        return undefined;
      const evidence = {
        guards,
        issueLedger: {
          version: ledger.version,
          valueDigest: digest(ledger.value),
        },
        launch,
        completedPlan: {
          version: plannedLaunch.version,
          valueDigest: digest(plannedLaunch.value),
          invocation: plan.invocation,
        },
        invariant:
          "Stock worker reserves issue usage and local execution before creating an execution process; prior owners are fenced.",
      };
      return {
        recordDigest: digest(
          store.read(
            nativeReviewKey(
              configuration.id,
              `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
            ),
          ).value,
        ),
        invocation: pending.invocation,
        proofDigest: digest(evidence),
        evidence,
      };
    };
    let registrationContext: OrchestrationHostRunContext | undefined;
    const publicationOnly =
      configuration.runtime.changeRequests?.some(
        (rule) =>
          rule.sourceId === proposal.source.sourceId &&
          rule.publicationReadiness === "trusted-local-reviewed",
      ) === true;
    // Human approval, or (only on explicit opt-in) the current bounded-local
    // policy decision; assertCurrent still checks policy/template currency.
    const publicationDecision = () =>
      proposal.approval
        ? { authority: "human-approval" as const, decision: proposal.approval }
        : proposal.policyDecision &&
            configuration.runtime.changeRequests?.some(
              (rule) =>
                rule.sourceId === proposal.source.sourceId &&
                rule.publicationAuthority === "bounded-local-policy",
            )
          ? {
              authority: "bounded-local-policy" as const,
              decision: proposal.policyDecision,
            }
          : undefined;
    const publicationEvidence = async (
      request: OrchestrationWorkerRequest,
      revision: string | undefined,
      abort: AbortSignal,
    ) => {
      abort.throwIfAborted();
      const item = await assertCurrent();
      if (
        !evaluateOrchestrationFocus(configuration.focus, {
          projectId: project.id,
          action: "publish-pr",
          ...item.scope,
        }).allowed
      )
        throw new Error("Exact current publish-pr scope grant required");
      const review = readNativeReviewRecord(
        store,
        nativeReviewKey(
          configuration.id,
          `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
        ),
      );
      const validation = readNativeLocalValidation(
        store,
        nativeValidationKey(
          configuration.id,
          review?.revision === review?.initialRevision
            ? id
            : `${id}/review/${revision}`,
        ),
      );
      if (
        review?.state !== "clean" ||
        !hasCleanInitialReviewEvidence(review) ||
        review.revision !== revision ||
        review.binding.proposalId !== id ||
        review.binding.configurationRevision !== configuration.revision ||
        review.binding.proposalDigest !== proposal.digest ||
        review.binding.sourceRevision !== proposal.sourceRevision ||
        validation?.state !== "passed" ||
        validation.revision !== revision ||
        validation.configurationRevision !== configuration.revision ||
        validation.commandsDigest !==
          digest(
            configuration.runtime.localValidation?.filter(
              (check) => check.projectId === project.id,
            ),
          ) ||
        validation.evaluatedScope <= 0 ||
        (await resolveOrchestrationGitRevision(
          project,
          task,
          abort,
          request.baseRevision,
        )) !== revision
      )
        throw new Error(
          "Publication requires current passing validation and separate clean review on the exact approved revision",
        );
      return { review, validation };
    };
    // One gated, re-verified publisher view for registration and its read-only
    // resumability check. Named fences plus GitHub reconcile let the shared
    // registrar resume an interrupted publication as reviewed publication does.
    const gatedPublisher = async (
      request: OrchestrationWorkerRequest,
      abort: AbortSignal,
    ): Promise<
      | { evidence: string }
      | {
          context: OrchestrationHostRunContext;
          publisher: CoworkOrchestrationFactoryOptions["changeRequests"];
          target: NonNullable<
            ReturnType<typeof nativePublicationGate>["target"]
          >;
        }
    > => {
      const gate = nativePublicationGate(configuration, proposal, task, true);
      const context = registrationContext;
      if (gate.missing.length || !gate.target || !context)
        return { evidence: gate.evidence };
      const assertPublishable = async () => {
        await publicationEvidence(request, request.revision, abort);
      };
      await assertPublishable();
      const publisher =
        options.lifecycleHost?.publisher?.(gate.target) ??
        createNativeChangeRequestPublisher({
          configuration,
          target: gate.target,
        });
      const reconcile =
        gate.target.source.hub.kind === "github"
          ? publisher.reconcile?.bind(publisher)
          : undefined;
      const resumable = reconcile
        ? publisher.resumable?.bind(publisher)
        : undefined;
      const gated: CoworkOrchestrationFactoryOptions["changeRequests"] = {
        async authorize(...args) {
          await assertPublishable();
          return publisher.authorize(...args);
        },
        async create(request, intent, signal, beforeEffect) {
          await assertPublishable();
          return publisher.create(request, intent, signal, async (effect) => {
            await assertPublishable();
            if (!beforeEffect)
              throw new Error("Durable publication effect fence unavailable");
            await beforeEffect(effect);
          });
        },
        async attest(...args) {
          await assertPublishable();
          return publisher.attest(...args);
        },
        ...(reconcile
          ? {
              async reconcile(
                request: OrchestrationWorkerRequest,
                intent: string,
                signal: AbortSignal,
              ) {
                await assertPublishable();
                const receipt = await reconcile(request, intent, signal);
                await assertPublishable();
                return receipt;
              },
            }
          : {}),
        ...(resumable
          ? {
              async resumable(
                request: OrchestrationWorkerRequest,
                intent: string,
                signal: AbortSignal,
              ) {
                await assertPublishable();
                return resumable(request, intent, signal);
              },
            }
          : {}),
      };
      return {
        context,
        publisher: gated,
        target: gate.target,
      };
    };
    const host: MultiProjectHost & {
      assessRecordedPhase(
        request: OrchestrationWorkerRequest,
        revision: string,
        abort: AbortSignal,
        receipt?: Parameters<NonNullable<MultiProjectHost["assessPhase"]>>[1],
      ): ReturnType<NonNullable<MultiProjectHost["assessPhase"]>>;
    } = {
      async continueReservation(reservation, successor, abort) {
        abort.throwIfAborted();
        await assertCurrent();
        if (digest(successor) !== digest(task)) return null;
        return retainedNativeReservationContinuation(
          store,
          configuration,
          proposal,
          journal,
          reservation,
        );
      },
      bindRun(runContext) {
        const { lease } = runContext;
        registrationContext = {
          ...runContext,
          lease: Object.freeze({ ...lease }),
        };
        const previous = journal.readHostRecord(cause.recordKey);
        if (previous.version === 0) {
          if (
            !journal.compareAndSwapHostRecord(
              catalog.id,
              lease,
              cause.recordKey,
              0,
              binding,
              {
                kind: "native-approved-proposal-bound",
              },
            )
          )
            throw new Error("Native proposal cause conflict");
        } else if (
          previous.version !== 1 ||
          digest(previous.value) !== cause.recordDigest
        ) {
          throw new Error("Native proposal cause changed");
        }
        const state = journal.states(catalog.id)[0]!;
        const seed = {
          specify: proposal.artifacts!.specification,
          plan: proposal.artifacts!.plan,
          decompose: JSON.stringify({
            investigationDigest: digest(proposal.artifacts!.investigation),
            acceptanceDigest: digest(proposal.artifacts!.acceptance),
            templateDigest: digest(template),
            taskId: task.id,
          }),
        };
        if (
          state.stage === "specify" &&
          state.status === "pending" &&
          !Object.keys(state.artifacts).length
        ) {
          journal.checkpoint(
            catalog.id,
            lease,
            state,
            { ...state, stage: "implement", artifacts: seed },
            `native-seed:${catalog.id}`,
            "native-approved-artifacts-seeded",
          );
        } else if (
          Object.entries(seed).some(
            ([stage, artifact]) =>
              state.artifacts[stage as "specify" | "plan" | "decompose"] !==
              artifact,
          )
        ) {
          throw new Error("Native lifecycle seed evidence changed");
        }
        return this;
      },
      async authorize(request) {
        const { pullRequest: _pullRequest, ...requestedTask } = request.task;
        if (
          request.task.id !== task.id ||
          request.task.projectId !== project.id ||
          digest(requestedTask) !== digest(task)
        )
          return false;
        await assertCurrent();
        if (
          publicationOnly &&
          !options.lifecycleHost &&
          request.stage === "verify" &&
          journal.readHostRecord(
            publicationReadinessKey(catalog.id, taskKey(task)),
          ).version > 0
        ) {
          const gate = nativePublicationGate(
            configuration,
            proposal,
            task,
            true,
          );
          await publicationEvidence(request, request.revision, signal);
          return !gate.missing.length && !!publicationDecision();
        }
        if (request.stage !== "implement") {
          const gate = nativePublicationGate(
            configuration,
            proposal,
            task,
            true,
          );
          return (
            !gate.missing.length &&
            !!options.lifecycleHost &&
            options.lifecycleHost.authorize(request, signal)
          );
        }
        if (
          store.read(
            nativeReviewKey(
              configuration.id,
              `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
            ),
          ).value !== null
        )
          throw new Error(
            "Existing durable review run prevents another initial implementation; its attempt budget cannot reset across proposal or configuration revisions",
          );
        return true;
      },
      execute,
      resolveRevision: resolveOrchestrationGitRevision,
      async observeSourceItem() {
        const item = await assertCurrent();
        return {
          labels: item.labels ?? [],
          evidence: `native-source:${proposal.sourceRevision}`,
        };
      },
      async resumePhase(state, abort, reserve) {
        const priorReview = readNativeReviewRecord(
          store,
          nativeReviewKey(
            configuration.id,
            `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
          ),
        );
        const continuation = priorReview ? unadmittedRepairProof() : undefined;
        if (
          !configuration.runtime.reviewLoop ||
          options.lifecycleHost ||
          state.stage !== "implement" ||
          !state.invocation ||
          !state.artifacts.implement ||
          (priorReview && !continuation) ||
          readNativeLocalValidation(
            store,
            nativeValidationKey(configuration.id, id),
          )?.state !== "failed"
        )
          return null;
        const events = journal.events(catalog.id);
        const prior = events.find(
          (event) =>
            event.kind === "reserved" &&
            event.state.key === state.key &&
            event.state.invocation === state.invocation,
        )?.state;
        const recorded = events.find(
          (event) =>
            event.kind === "phase-outcome-recorded" &&
            event.state.key === state.key &&
            event.state.invocation === state.invocation &&
            event.state.revision === state.revision &&
            event.state.artifacts.implement === state.artifacts.implement,
        );
        if (
          !prior ||
          prior.stage !== "implement" ||
          prior.intent !== state.intent ||
          prior.baseRevision !== state.baseRevision ||
          !recorded ||
          task.requiresContracts.length
        )
          return null;
        const payload = {
          stage: prior.stage,
          project: {
            id: project.id,
            repositoryRoot: realpathSync(project.repositoryRoot),
          },
          task,
          artifacts: prior.artifacts,
          contracts: {},
          revision: prior.revision,
          baseRevision: prior.baseRevision,
          failures: prior.failures,
        };
        const request: OrchestrationWorkerRequest = {
          ...payload,
          invocation: state.invocation,
          intent: digest(payload),
        };
        const launch = z
          .object({
            schemaVersion: z.literal(1),
            trust: z.literal("trusted-local"),
            backendAttested: z.literal(false),
            invocation: z.literal(state.invocation),
            intent: z.literal(request.intent),
            stage: z.literal("implement"),
            projectId: z.literal(project.id),
            taskId: z.literal(task.id),
            outcome: z.literal("completed"),
            requestDigest: z.literal(digest(request)),
            configurationRevision: z.literal(configuration.revision),
          })
          .safeParse(
            store.read(
              `local-execution/${digest([configuration.id, state.invocation])}`,
            ).value,
          );
        if (
          !launch.success ||
          request.intent !== prior.intent ||
          state.revision !==
            (await resolveOrchestrationGitRevision(
              project,
              task,
              abort,
              state.baseRevision,
            ))
        )
          return null;
        await assertCurrent();
        reserve();
        if (continuation) {
          const currentProof = unadmittedRepairProof();
          if (digest(currentProof ?? null) !== digest(continuation))
            throw new Error(
              "Unadmitted repair evidence changed after reservation",
            );
          if (
            !currentProof ||
            !store.compareAndSwap(
              `native-repair-prelaunch/${currentProof.proofDigest}`,
              0,
              currentProof,
              {
                kind: "native-repair-prelaunch-proof",
                at: new Date().toISOString(),
              },
            )
          )
            throw new Error("Unadmitted repair proof reservation conflict");
          resumeUnadmittedFix = currentProof;
        }
        return this.assessRecordedPhase(request, state.revision, abort);
      },
      async resumeInterruptedPhase(state, abort, reserve) {
        return this.resumePhase!(state, abort, reserve);
      },
      async assessPhase(request, receipt, revision, abort) {
        return this.assessRecordedPhase(request, revision, abort, receipt);
      },
      async assessRecordedPhase(request, revision, abort, receipt) {
        const implementedRevision = revision;
        const validateRevision = async (
          expected: string,
          validationSignal: AbortSignal,
        ) =>
          runNativeLocalValidation({
            configuration,
            proposalId: id,
            projectId: project.id,
            repositoryRoot: project.repositoryRoot,
            revision: expected,
            validationAttempt:
              expected === implementedRevision && receipt
                ? undefined
                : expected,
            signal: validationSignal,
            store,
            write,
            assertCurrent: async () => {
              await assertCurrent();
              if (
                (await resolveOrchestrationGitRevision(
                  project,
                  task,
                  validationSignal,
                  request.baseRevision,
                )) !== expected
              )
                throw new Error(
                  "Implementation changed during local validation",
                );
            },
          });
        let validation = await validateRevision(revision, abort);
        let reviewEvidence = "";
        let reviewed = false;
        if (
          (validation?.state === "passed" ||
            (configuration.runtime.reviewLoop &&
              validation?.state === "failed")) &&
          validation.evaluatedScope > 0 &&
          (configuration.runtime.reviewLoop ||
            publicationOnly ||
            options.workflow?.enabled(proposal) ||
            options.lifecycleHost)
        ) {
          const review = await runNativeReviewLoop({
            store,
            namespace: configuration.id,
            proposalId: id,
            runKey: `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
            proposalDigest: proposal.digest!,
            sourceRevision: proposal.sourceRevision,
            configurationRevision: configuration.revision,
            request,
            revision,
            maxIterations:
              configuration.runtime.reviewLoop?.maxIterations ?? 10,
            planRepairs: !!configuration.runtime.issueLimits,
            repairValidation: !!configuration.runtime.reviewLoop,
            resumeUnadmittedFix,
            timeoutMs: configuration.focus.budgets.maxRuntimeMs,
            signal: abort,
            execute,
            readModelObservation: (invocation) =>
              readNativeLaunchModelObservation(store, {
                ...invocation,
                namespace: configuration.id,
                configurationRevision: configuration.revision,
                projectId: project.id,
                taskId: task.id,
              }),
            // Pure Git/receipt checks reuse this pass's fenced observation.
            // Every worker admission, host validation and publication still refreshes remotely.
            assertCurrent: assertObservedCurrent,
            resolveRevision: (reviewSignal) =>
              resolveOrchestrationGitRevision(
                project,
                task,
                reviewSignal,
                request.baseRevision,
              ),
            validate: async (current, reviewSignal) =>
              (current === revision
                ? validation
                : await validateRevision(current, reviewSignal)) ?? null,
            onStage: options.workflow?.enabled(proposal)
              ? (event) => {
                  const checked = readNativeLocalValidation(
                    store,
                    nativeValidationKey(
                      configuration.id,
                      event.revision === revision
                        ? id
                        : `${id}/review/${event.revision}`,
                    ),
                  );
                  return options.workflow!.reviewEvent(
                    proposal,
                    {
                      ...event,
                      validation: checked
                        ? {
                            evaluatedScope: checked.evaluatedScope,
                            checks: checked.checks.map(({ name, state }) => ({
                              name,
                              state,
                            })),
                          }
                        : undefined,
                    },
                    abort,
                  );
                }
              : undefined,
          });
          reviewEvidence = `Native acceptance/repair/review loop ${review.state}; iterations ${review.attempts}; ${review.evidence}. `;
          if (review.state !== "clean")
            return {
              state: review.state === "unknown" ? "unknown" : "blocked",
              revision: review.revision,
              ...(review.revision !== implementedRevision
                ? { supersedesRevision: implementedRevision }
                : {}),
              evaluatedScope: validation.evaluatedScope,
              checks: validation.checks.map(({ name, state }) => ({
                name,
                state,
              })),
              evidence: reviewEvidence,
            };
          revision = review.revision;
          validation = await validateRevision(revision, abort);
          reviewed = true;
        }
        if (validation?.state === "passed") {
          const gate = nativePublicationGate(
            configuration,
            proposal,
            task,
            true,
          );
          if (
            !gate.missing.length &&
            reviewed &&
            options.lifecycleHost &&
            receipt
          ) {
            await assertCurrent();
            const policy = await options.lifecycleHost.assessPhase(
              request,
              receipt,
              revision,
              abort,
            );
            return {
              ...policy,
              ...(revision !== implementedRevision
                ? { supersedesRevision: implementedRevision }
                : {}),
            };
          }
          return {
            state: "needs-human",
            revision,
            ...(reviewed && revision !== implementedRevision
              ? { supersedesRevision: implementedRevision }
              : {}),
            evaluatedScope: validation.evaluatedScope,
            checks: validation.checks.map(({ name, state }) => ({
              name,
              state,
            })),
            evidence:
              reviewEvidence +
              gate.evidence +
              (!reviewed
                ? " Separate clean read-only review is required."
                : "") +
              " Mandatory independent phase-critic/critical approval proof remains required before advancing; finished is not required for PR registration.",
          };
        }
        return {
          state: validation
            ? validation.state === "failed"
              ? "blocked"
              : "unknown"
            : "needs-human",
          revision,
          evaluatedScope: validation?.evaluatedScope ?? 0,
          checks:
            validation?.checks.map(({ name, state }) => ({ name, state })) ??
            [],
          evidence:
            reviewEvidence +
            (validation
              ? `Local validation ${validation.state}; evaluated scope ${validation.evaluatedScope}. ${validation.diagnostic ?? ""} `
              : "") +
            "Native implementation recorded; independent phase-critic/critical approval proof is unavailable. Verification, publication and completion remain blocked.",
        };
      },
      async publicationReadiness(request, revision, abort) {
        if (!publicationOnly || options.lifecycleHost) return null;
        const gate = nativePublicationGate(configuration, proposal, task, true);
        const authorized = publicationDecision();
        if (
          gate.missing.length ||
          configuration.runtime.executionTrust !== "trusted-local" ||
          !authorized
        )
          return null;
        if (
          readNativeReviewRecord(
            store,
            nativeReviewKey(
              configuration.id,
              `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
            ),
          )?.state !== "clean"
        )
          return null;
        const { review, validation } = await publicationEvidence(
          request,
          revision,
          abort,
        );
        if (review.binding.originalRequestDigest !== digest(request))
          throw new Error(
            "Publication review does not bind to the original implementation request",
          );
        const policy = authorized.authority === "bounded-local-policy";
        return {
          policy: "trusted-local-reviewed",
          trust: "trusted-local",
          backendAttested: false,
          revision,
          requestDigest: digest(request),
          ...(policy ? { authority: authorized.authority } : {}),
          approvalDigest: digest(authorized.decision),
          validationDigest: digest(validation),
          reviewDigest: digest(review),
          evidence: policy
            ? "Explicit revisioned publication-only policy with opt-in bounded-local policy authority (not a human approval); host-run acceptance and separate clean CLI review. Draft only; exact-head human PR approval remains the only merge gate. Trusted-local, not backend-attested; independent phase/final proof and remote checks remain required."
            : "Explicit revisioned publication-only policy; current human approval, host-run acceptance and separate clean CLI review. Trusted-local, not backend-attested; independent phase/final proof and remote checks remain required.",
        };
      },
      async afterTask(registeredProject, registeredTask, state, abort) {
        await assertCurrent();
        if (!options.lifecycleHost)
          return {
            state: "needs-human",
            revision: state.revision ?? "",
            evaluatedScope: 0,
            checks: [],
            evidence:
              "Native completion still requires an independent final host policy",
          };
        return options.lifecycleHost.afterTask(
          registeredProject,
          registeredTask,
          state,
          abort,
        );
      },
      async validate(request, abort) {
        if (options.lifecycleHost && request.task.pullRequest) {
          await assertCurrent();
          return options.lifecycleHost.validate(request, abort);
        }
        throw new Error(
          "Native acceptance requires independently verified host evidence",
        );
      },
      async observe(registeredProject, registeredTask, abort) {
        if (options.lifecycleHost && registeredTask.pullRequest) {
          await assertCurrent();
          return options.lifecycleHost.observe(
            registeredProject,
            registeredTask,
            abort,
          );
        }
        throw new Error(
          "Native hub gates require explicit change-request binding and current policy evidence",
        );
      },
      async registerChangeRequest(request, abort) {
        await assertCurrent();
        const publication = await gatedPublisher(request, abort);
        if (!("publisher" in publication))
          return { state: "blocked", evidence: publication.evidence };
        return createOrchestrationChangeRequestRegistrar(
          publication.context,
          publication.publisher,
          publication.target,
        )(request, abort);
      },
      async resumableRegistration(request, abort) {
        await assertCurrent();
        const publication = await gatedPublisher(request, abort);
        if (!("publisher" in publication)) return false;
        return createOrchestrationChangeRequestResumability(
          publication.context,
          publication.publisher,
          publication.target,
        )(request, abort);
      },
    };
    try {
      return await runMultiProjectOrchestrationPass({
        catalog,
        journal,
        host,
        signal,
      });
    } finally {
      journal.close();
    }
  };
  return {
    available,
    async dispatch(
      item: OrchestrationDiscoveredItem,
      proposal: OrchestrationProposal,
      signal: AbortSignal,
    ) {
      approved(proposal);
      if (
        priorProposalExecutionHold(
          proposal,
          queue.list().map((entry) => entry.proposal),
          { configuration, store },
        )
      )
        throw new Error(
          "Earlier execution remains held; exact retained continuation evidence is required",
        );
      if (
        !available ||
        item.sourceId !== proposal.source.sourceId ||
        item.projectId !== proposal.source.projectId ||
        item.id !== proposal.source.id ||
        item.kind !== proposal.source.kind ||
        item.revision !== proposal.sourceRevision
      )
        throw new Error("Native dispatch source/journal binding unavailable");
      const templates = configuration.taskTemplates.filter(
        (t) => t.projectId === item.projectId,
      );
      if (templates.length !== 1)
        throw new Error(
          "Native implementation requires one trusted project template",
        );
      const template = templates[0]!;
      if (
        proposal.policyDecision &&
        (!configuration.runtime.proposalPolicy ||
          digest(configuration.runtime.proposalPolicy) !==
            proposal.policyDecision.policyDigest ||
          digest(template) !== proposal.policyDecision.templateDigest ||
          !configuration.runtime.proposalPolicy.rules.some(
            (rule) =>
              rule.sourceId === item.sourceId &&
              rule.taskTemplateId === template.id,
          ))
      )
        throw new Error(
          "Native proposal policy/template changed before admission",
        );
      const binding = bindingFor(proposal, template);
      const project = configuration.projects.find(
        (p) => p.id === item.projectId,
      );
      if (!project)
        throw new Error("Native implementation project is unregistered");
      const catalog = parseOrchestrationCatalog({
        id: `native-${digest([configuration.id, proposal.id]).slice(0, 32)}`,
        projects: [project],
        tasks: [
          {
            ...createOrchestrationProposalTask(
              template,
              item,
              configuration.revision,
            ),
            sourceItem: {
              provider: item.kind === "issue" ? "github" : "azure-devops",
              id: item.id,
              url: item.url,
              cause: {
                recordKey: `native-proposal:${digest(binding)}`,
                recordVersion: 1,
                recordDigest: digest(binding),
              },
            },
          },
        ],
        maxConcurrency: configuration.focus.maxConcurrency,
        maxRounds: 1,
        maxRepairAttempts: Math.min(3, configuration.focus.budgets.maxAttempts),
        invocationTimeoutMs: Math.min(
          3_600_000,
          configuration.focus.budgets.maxRuntimeMs,
        ),
      });
      const retained = records();
      if (
        retained.some(
          (entry) =>
            parseOrchestrationProposal(entry.proposal).id === proposal.id,
        )
      )
        throw new Error(
          "Native proposal was already admitted; use retained lifecycle recovery",
        );
      retained.push({ schemaVersion: 1, proposal, template, catalog });
      indexSchema.parse(retained);
      write(indexKey(configuration.id), retained, "native-lifecycle-admitted");
      const result = await advance(proposal.id, signal);
      return { receipt: `native-admission:${catalog.id}:${result.status}` };
    },
    async recover(signal: AbortSignal) {
      const diagnostics: string[] = [];
      if (!available) return diagnostics;
      for (const id of ids()) {
        if (readDeliveryRelease(store, configuration.id, id)) continue;
        try {
          const { catalog, proposal } = read(id);
          const journal = new MultiProjectJournal(context.journalPath!);
          let resumable: boolean;
          try {
            const exists = journal.hasRun(catalog.id);
            const states = exists ? journal.states(catalog.id) : [];
            resumable =
              !exists ||
              states.some(
                (s) =>
                  ["pending", "running"].includes(s.status) ||
                  (configuration.runtime.reviewLoop &&
                    ["needs-input", "unknown"].includes(s.status) &&
                    s.stage === "implement" &&
                    s.artifacts.implement &&
                    readNativeLocalValidation(
                      store,
                      nativeValidationKey(configuration.id, id),
                    )?.state === "failed" &&
                    (() => {
                      const review = readNativeReviewRecord(
                        store,
                        nativeReviewKey(
                          configuration.id,
                          `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
                        ),
                      );
                      return !review || !!expiredUnadmittedNativeFix(review);
                    })()),
              );
          } finally {
            journal.close();
          }
          if (resumable) await advance(id, signal);
        } catch {
          signal.throwIfAborted();
          diagnostics.push(
            `Native lifecycle ${id} requires reconciliation: current approval/source/configuration, journal lease or ownership could not be established; no dispatch is replayed.`,
          );
        }
      }
      return diagnostics;
    },
    summaries() {
      if (!available) return [];
      const journal = new MultiProjectJournal(context.journalPath!);
      try {
        return ids().map((id) => {
          const { catalog, proposal } = read(id);
          const release = readDeliveryRelease(store, configuration.id, id);
          return {
            proposalId: id,
            ...(release ? { released: release.reason } : {}),
            runId: catalog.id,
            configurationRevision: proposal.configurationRevision,
            currentConfiguration:
              proposal.configurationRevision === configuration.revision,
            tasks: journal.hasRun(catalog.id)
              ? journal.states(catalog.id).map((state) => {
                  const validation =
                    (state.revision
                      ? readNativeLocalValidation(
                          store,
                          nativeValidationKey(
                            configuration.id,
                            `${id}/review/${state.revision}`,
                          ),
                        )
                      : null) ??
                    readNativeLocalValidation(
                      store,
                      nativeValidationKey(configuration.id, id),
                    );
                  return {
                    key: taskKey(catalog.tasks[0]!),
                    stage: state.stage,
                    status: state.status,
                    ...(state.reason !== undefined
                      ? { reason: state.reason }
                      : {}),
                    implementationRecorded: Boolean(state.artifacts.implement),
                    ...(state.pullRequest
                      ? {
                          pullRequest: state.pullRequest,
                          changeRequestEvidence: state.changeRequestEvidence,
                        }
                      : {}),
                    ...(state.publicationOnly
                      ? { publicationOnly: true as const }
                      : {}),
                    ...(validation
                      ? {
                          localValidation: validation,
                        }
                      : {}),
                  };
                })
              : [],
          };
        });
      } finally {
        journal.close();
      }
    },
  };
}
