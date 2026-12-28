import { realpathSync } from "node:fs";
import { z } from "zod";
import {
  digest,
  humanStop,
  taskKey,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import { MultiProjectJournal } from "./MultiProjectJournal.js";
import {
  OrchestrationWorkspaceStore,
  readWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import {
  workspaceConfigurationSchema,
  type WorkspaceStoreGuard,
} from "./OrchestrationWorkspaceContract.js";
import { readNativeDispatchBinding } from "./OrchestrationNativeDispatch.js";
import {
  nativeReviewKey,
  readNativeReviewRecord,
  hasCleanInitialReviewEvidence,
} from "./OrchestrationNativeReview.js";
import {
  nativeValidationKey,
  readNativeLocalValidation,
  runNativeLocalValidation,
} from "./OrchestrationNativeValidation.js";
import { nativePublicationGate } from "./OrchestrationNativePublication.js";
import { createNativeChangeRequestPublisher } from "./OrchestrationNativePublisher.js";
import {
  createOrchestrationChangeRequestRegistrar,
  type CoworkChangeRequestReceipt,
  type CoworkOrchestrationFactoryOptions,
} from "./MultiProjectCoworkFactory.js";
import {
  createOrchestrationDiscoveryAdapter,
  type OrchestrationDiscoveryTransport,
} from "./OrchestrationDiscovery.js";
import { workspaceDiscoveryTransport } from "./OrchestrationWorkspaceHost.js";
import {
  createGithubWorkflow,
  type GithubWorkflowTransport,
} from "./OrchestrationGithubWorkflow.js";
import { retainedGithubWorkflowAdmission } from "./OrchestrationWorkflowContract.js";
import { resolveOrchestrationGitRevision } from "./MultiProjectWorker.js";
import { recordNativePrRisk } from "./OrchestrationPrRiskEvidence.js";
import {
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
} from "./OrchestrationOperations.js";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const reviewedPublicationInputSchema = z.strictObject({
  proposalId: sha,
  configurationRevision: z.number().int().positive(),
  previousConfiguration: workspaceConfigurationSchema,
  revision: z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/),
  reviewDigest: sha,
  validationDigest: sha,
  reason: z.string().trim().min(1).max(4000),
});

/** Explicit local publication authority, not a new plan approval or execution attestation. */
export async function publishReviewedWorkspaceImplementation(
  database: string,
  input: unknown,
  options: {
    signal?: AbortSignal;
    discoveryTransport?: OrchestrationDiscoveryTransport;
    workflowTransport?: GithubWorkflowTransport;
    publisher?: CoworkOrchestrationFactoryOptions["changeRequests"];
  } = {},
) {
  const approval = reviewedPublicationInputSchema.parse(input);
  const signal = AbortSignal.any([
    options.signal ?? new AbortController().signal,
    AbortSignal.timeout(600_000),
  ]);
  const store = new OrchestrationWorkspaceStore(database);
  const journal = new MultiProjectJournal(database);
  let publicationJournal: MultiProjectJournal | undefined;
  let lease: ReturnType<MultiProjectJournal["claim"]> | undefined;
  try {
    const capturedGuards = new Map<string, WorkspaceStoreGuard>();
    const authorityStore = {
      read(key: string) {
        const snapshot = store.read(key);
        const valueDigest = digest(snapshot.value);
        const prior = capturedGuards.get(key);
        if (
          prior &&
          (prior.version !== snapshot.version ||
            prior.valueDigest !== valueDigest)
        )
          throw new Error("Reviewed publication authority changed");
        capturedGuards.set(key, {
          key,
          version: snapshot.version,
          valueDigest,
        });
        return snapshot;
      },
      compareAndSwap: store.compareAndSwap.bind(store),
      withGuard: store.withGuard.bind(store),
      events: store.events.bind(store),
    };
    const config = readWorkspaceConfiguration(authorityStore);
    const previous = approval.previousConfiguration;
    const { proposal, task, template, catalog } = readNativeDispatchBinding(
      authorityStore,
      config.id,
      approval.proposalId,
    );
    const project = catalog.projects[0]!;
    const gate = nativePublicationGate(config, proposal, task, true);
    const rule = config.runtime.changeRequests?.find(
      (entry) => entry.sourceId === proposal.source.sourceId,
    );
    if (
      config.revision !== approval.configurationRevision ||
      config.revision !== previous.revision + 1 ||
      previous.revision !== proposal.configurationRevision ||
      gate.missing.length ||
      !gate.target ||
      rule?.publicationReadiness !== "trusted-local-reviewed" ||
      config.runtime.executionTrust !== "trusted-local" ||
      !proposal.approval ||
      digest(project) !==
        digest(previous.projects.find((entry) => entry.id === project.id)) ||
      digest(template) !==
        digest(previous.taskTemplates.find((entry) => entry.id === template.id))
    )
      throw new Error(
        "Exact reviewed lifecycle and current publication-only authority required",
      );
    // Only the one publication rule/grant may change; all execution and accounting policy remains bound.
    const expected = structuredClone(previous);
    expected.revision = config.revision;
    if (
      !expected.focus.permissions.some(
        (entry) =>
          entry.projectId === project.id && entry.action === "publish-pr",
      )
    )
      expected.focus.permissions.push({
        projectId: project.id,
        action: "publish-pr",
      });
    expected.runtime.changeRequests = [
      ...(previous.runtime.changeRequests ?? []).filter(
        (entry) => entry.sourceId !== rule.sourceId,
      ),
      rule,
    ];
    if (digest(config) !== digest(workspaceConfigurationSchema.parse(expected)))
      throw new Error(
        "Publication handoff cannot change execution, source, scope, accounting or other policy",
      );
    let historical = false;
    let cursor = 0;
    while (true) {
      const events = store.events(cursor);
      historical ||= events.some(
        (event) =>
          event.key === "workspace:configuration" &&
          event.version === previous.revision &&
          event.valueDigest === digest(previous),
      );
      if (historical || events.length < 10000) break;
      cursor = events.at(-1)!.sequence;
    }
    if (!historical)
      throw new Error("Previous configuration lacks canonical history");
    const ownerKey = `service-owner/${orchestrationServiceDigest(config.id)}`;
    const owner = authorityStore.read(ownerKey);
    if (
      z.object({ state: z.literal("released") }).safeParse(owner.value)
        .success !== true ||
      readOrchestrationOperationSummary(store, config.id).reserved !== 0
    )
      throw new Error(
        "Stop and settle service ownership before reviewed publication",
      );
    lease = journal.claim(660_000);
    const key = taskKey(task);
    const state = journal.states(catalog.id).find((entry) => entry.key === key);
    if (
      !state ||
      state.status !== "needs-input" ||
      state.stage !== "implement" ||
      state.revision !== approval.revision ||
      !state.artifacts.implement ||
      !state.invocation ||
      task.dependsOn.length ||
      task.requiresContracts.length
    )
      throw new Error("Exact held, reviewed implementation required");
    const reviewKey = nativeReviewKey(
      config.id,
      `${proposal.source.sourceId}/${proposal.source.projectId}/${proposal.source.id}`,
    );
    const repairedValidationKey = nativeValidationKey(
      config.id,
      `${proposal.id}/review/${state.revision}`,
    );
    const validationKey =
      authorityStore.read(repairedValidationKey).value === null
        ? nativeValidationKey(config.id, proposal.id)
        : repairedValidationKey;
    const review = readNativeReviewRecord(authorityStore, reviewKey);
    const validation = readNativeLocalValidation(authorityStore, validationKey);
    const last = review?.history.at(-1);
    if (
      !review ||
      review.state !== "clean" ||
      !hasCleanInitialReviewEvidence(review) ||
      digest(review) !== approval.reviewDigest ||
      review.revision !== state.revision ||
      review.binding.proposalId !== proposal.id ||
      review.binding.proposalDigest !== proposal.digest ||
      review.binding.sourceRevision !== proposal.sourceRevision ||
      review.binding.configurationRevision !== previous.revision ||
      review.findings.length ||
      last?.stage !== "review" ||
      last.state !== "completed" ||
      last.resultingRevision !== state.revision ||
      last.receipt?.kind !== "completed" ||
      last.receipt.findings.length ||
      !validation ||
      digest(validation) !== approval.validationDigest ||
      validation.state !== "passed" ||
      validation.revision !== state.revision ||
      validation.configurationRevision !== previous.revision ||
      validation.evaluatedScope <= 0 ||
      !validation.checks.length ||
      validation.checks.some(
        (check) => check.state !== "passed" || check.exitCode !== 0,
      ) ||
      validation.commandsDigest !==
        digest(
          config.runtime.localValidation?.filter(
            (check) => check.projectId === project.id,
          ),
        )
    )
      throw new Error(
        "Exact passing acceptance and clean separate review required",
      );
    const reviewLaunchKey = `local-execution/${digest([config.id, last.invocation])}`;
    if (
      !z
        .object({
          outcome: z.literal("completed"),
          stage: z.literal("review"),
          invocation: z.literal(last.invocation),
          requestDigest: z.literal(last.requestDigest),
          configurationRevision: z.literal(previous.revision),
        })
        .safeParse(authorityStore.read(reviewLaunchKey).value).success
    )
      throw new Error("Completed separate reviewer execution required");
    const reserved = journal
      .events(catalog.id)
      .find(
        (event) =>
          event.kind === "reserved" &&
          event.state.invocation === state.invocation &&
          event.state.key === key &&
          event.state.stage === "implement",
      )?.state;
    if (!reserved)
      throw new Error("Original implementation reservation required");
    const payload = {
      stage: reserved.stage,
      project: {
        id: project.id,
        repositoryRoot: realpathSync(project.repositoryRoot),
      },
      task,
      artifacts: reserved.artifacts,
      contracts: {},
      revision: reserved.revision,
      baseRevision: reserved.baseRevision,
      failures: reserved.failures,
    };
    const original: OrchestrationWorkerRequest = {
      ...payload,
      invocation: state.invocation,
      intent: digest(payload),
    };
    const launchKey = `local-execution/${digest([config.id, state.invocation])}`;
    const launch = z
      .object({
        outcome: z.literal("completed"),
        stage: z.literal("implement"),
        invocation: z.literal(state.invocation),
        requestDigest: z.literal(digest(original)),
        configurationRevision: z.literal(previous.revision),
      })
      .safeParse(authorityStore.read(launchKey).value);
    if (
      !launch.success ||
      original.intent !== reserved.intent ||
      review.binding.originalRequestDigest !== digest(original)
    )
      throw new Error("Original completed implementation binding required");
    authorityStore.read(`intake:queue:${digest(config.id)}`);
    const guards = [...capturedGuards.values()];
    publicationJournal = new MultiProjectJournal(database, Date.now, guards);
    let guarded = store.withGuard(guards[0]!);
    for (const guard of guards.slice(1)) guarded = guarded.withGuard(guard);
    const workflow = createGithubWorkflow({
      configuration: previous,
      store: guarded,
      transport: options.workflowTransport,
      discoveryTransport: () => options.discoveryTransport,
    });
    const assertGuards = () => {
      signal.throwIfAborted();
      for (const guard of guards) {
        const snapshot = store.read(guard.key);
        if (
          snapshot.version !== guard.version ||
          digest(snapshot.value) !== guard.valueDigest
        )
          throw new Error("Reviewed publication authority changed");
      }
      journal.renew(lease!, 660_000);
    };
    const assertCurrent = async () => {
      assertGuards();
      if (gate.target!.source.workflow)
        await workflow.assertApproved(proposal, signal);
      const source = await createOrchestrationDiscoveryAdapter(
        gate.target!.source,
        options.discoveryTransport ??
          workspaceDiscoveryTransport(gate.target!.source),
        config.focus,
        retainedGithubWorkflowAdmission(previous, guarded),
      ).refresh(proposal.source, signal);
      if (
        source.revision !== proposal.sourceRevision ||
        humanStop(source.labels ?? []) ||
        humanStop(task.labels) ||
        (await resolveOrchestrationGitRevision(
          project,
          task,
          signal,
          state.baseRevision,
        )) !== state.revision
      )
        throw new Error("Reviewed publication source/head changed");
      assertGuards();
    };
    await assertCurrent();
    const freshValidation = await runNativeLocalValidation({
      configuration: config,
      proposalId: `${proposal.id}/publication/${digest(approval)}`,
      projectId: project.id,
      repositoryRoot: project.repositoryRoot,
      revision: state.revision,
      signal,
      store: guarded,
      assertCurrent,
      write(recordKey, value, kind) {
        const snapshot = guarded.read(recordKey);
        if (
          !guarded.compareAndSwap(recordKey, snapshot.version, value, {
            kind,
            at: new Date().toISOString(),
          })
        )
          throw new Error("Publication acceptance evidence conflict");
      },
    });
    if (
      freshValidation?.state !== "passed" ||
      freshValidation.evaluatedScope <= 0 ||
      !freshValidation.checks.length ||
      freshValidation.checks.some((check) => check.state !== "passed")
    )
      throw new Error("Fresh current-policy publication acceptance required");
    const authorityKey = `native-reviewed-publication/${digest([config.id, proposal.id, state.revision])}`;
    const authority = {
      schemaVersion: 1,
      approval,
      configurationDigest: digest(config),
      validationDigest: digest(freshValidation),
      trust: "trusted-local",
      backendAttested: false,
    };
    const prior = guarded.read(authorityKey);
    if (prior.value !== null && digest(prior.value) !== digest(authority))
      throw new Error(
        "Reviewed publication authority differs; explicit reconciliation required",
      );
    if (
      prior.value === null &&
      !guarded.compareAndSwap(authorityKey, 0, authority, {
        kind: "native-reviewed-publication-authorized",
        at: new Date().toISOString(),
      })
    )
      throw new Error("Reviewed publication authority conflict");
    const request = {
      ...original,
      stage: "verify" as const,
      revision: state.revision,
      artifacts: state.artifacts,
    };
    const publisher =
      options.publisher ??
      createNativeChangeRequestPublisher({
        configuration: config,
        target: gate.target,
      });
    const reconcile =
      gate.target.source.hub.kind === "github"
        ? publisher.reconcile?.bind(publisher)
        : undefined;
    const result = await createOrchestrationChangeRequestRegistrar(
      { journal: publicationJournal, runId: catalog.id, lease },
      {
        async authorize(...args) {
          await assertCurrent();
          return publisher.authorize(...args);
        },
        async create(req, intent, abort, beforeEffect) {
          await assertCurrent();
          return publisher.create(req, intent, abort, async (effect) => {
            await assertCurrent();
            if (!beforeEffect)
              throw new Error("Durable publication fence required");
            await beforeEffect(effect);
          });
        },
        async attest(...args) {
          await assertCurrent();
          return publisher.attest(...args);
        },
        ...(reconcile
          ? {
              async reconcile(
                req: OrchestrationWorkerRequest,
                intent: string,
                abort: AbortSignal,
              ): Promise<CoworkChangeRequestReceipt | undefined> {
                await assertCurrent();
                const receipt = await reconcile(req, intent, abort);
                await assertCurrent();
                return receipt;
              },
            }
          : {}),
      },
      { target: gate.target, authorityDigest: digest(authority) },
    )(request, signal);
    if (result.state === "registered") {
      await assertCurrent();
      publicationJournal.checkpoint(
        catalog.id,
        lease,
        state,
        {
          ...state,
          pullRequest: result.pullRequest,
          changeRequestEvidence: result.evidence,
          reason:
            "Trusted-local reviewed linked PR registered; independent final proof and remote checks remain required. Publication is not finished.",
        },
        `reviewed-publication:${digest(authority)}`,
        "change-request-registered",
      );
      const { source, targetBranch, headBranch } = gate.target;
      if (
        source.hub.kind === "github" &&
        source.authentication?.kind === "github-cli"
      )
        await recordNativePrRisk({
          store: guarded,
          namespace: config.id,
          repository: source.hub.repository,
          repositoryRoot: project.repositoryRoot,
          pullRequest: result.pullRequest,
          headBranch,
          targetBranch,
          expectedHead: result.revision,
          authentication: source.authentication,
          signal,
          github: options.workflowTransport,
          beforeComment: async () => {
            await assertCurrent();
          },
        });
    }
    return {
      ...result,
      runId: catalog.id,
      revision: state.revision,
      trust: "trusted-local",
      backendAttested: false,
      finished: false,
    };
  } finally {
    try {
      publicationJournal?.close();
    } finally {
      try {
        if (lease) journal.release(lease);
      } finally {
        try {
          journal.close();
        } finally {
          store.close();
        }
      }
    }
  }
}
