import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import os from "node:os";
import { z } from "zod";
import {
  digest,
  publicationReadinessKey,
  publicationReadinessSchema,
  taskKey,
} from "./MultiProjectProtocol.js";
import {
  readNativeDispatchBinding,
  type WorkspaceNativeTickContext,
} from "./OrchestrationNativeDispatch.js";
import {
  prFollowupKey,
  prFollowupRecordSchema,
  prFollowupReviewModelKey,
  prFollowupReviewModelSchema,
  runWorkspacePrFollowup,
} from "./OrchestrationPrFollowup.js";
import {
  classifyPostPrReview,
  postPrReviewContractSchema,
} from "./OrchestrationReviewVerdict.js";
import {
  githubWorkflowTransport,
  type GithubWorkflowTransport,
} from "./OrchestrationGithubWorkflow.js";
import { createGithubAccountEnvironment } from "./OrchestrationGithubAccount.js";
import {
  capturedNativeThreadIds,
  readNativePrThreadPlan,
  referencedNativeThreadIds,
  settleNativePrFeedback,
} from "./OrchestrationPrFeedbackEffects.js";
import { checkNativePrFeedback } from "./OrchestrationPrFollowup.js";
import { reviewedPublicationAuthorityKey } from "./OrchestrationNativePublication.js";
import {
  hasCleanInitialReviewEvidence,
  nativeReviewKey,
  readNativeReviewModelDiversity,
  readNativeReviewRecord,
  relateReviewModels,
} from "./OrchestrationNativeReview.js";
import { runNativeLocalValidation } from "./OrchestrationNativeValidation.js";
import { reviewerModelFamilyReadinessEvidence } from "./OrchestrationPrReadiness.js";
import {
  adoReadinessTransport,
  produceFailBeforeFixReadinessEvidence,
  readHostReadinessCommentIds,
  runNativeAdoPrReadinessStep,
  runNativePrReadinessStep,
  settleHostReadinessCommentIds,
  writePrReadinessEvidence,
} from "./OrchestrationPrReadinessWorker.js";
import { MultiProjectJournal } from "./MultiProjectJournal.js";
import { createOrchestrationAzureCliReadTransport } from "./OrchestrationAzureCliTransport.js";
import type { OrchestrationDiscoveryTransport } from "./OrchestrationDiscovery.js";
import { OrchestrationWorkspaceStore } from "./OrchestrationWorkspace.js";
import type { run } from "./run.js";

const observerResult = z
  .object({
    schemaVersion: z.literal(1),
    outcome: z.enum([
      "handed_off",
      "waiting",
      "interrupted",
      "acknowledged",
      "merged",
      "one_pass",
    ]),
    feedback: z.record(z.string(), z.unknown()),
  })
  .passthrough();
const watchSchema = z.object({
  configurationDigest: z.string(),
  proposalId: z.string(),
  pullRequest: z.number(),
  state: z.enum([
    "observing",
    "handoff",
    "work",
    "effects",
    "blocked",
    "interrupted",
  ]),
  childPid: z.number().int().positive().optional(),
  observerHostname: z.string().optional(),
  operationId: z.string().uuid().optional(),
  observedHead: z.string().optional(),
  repairLocalHead: z.string().optional(),
  repairReason: z.string().optional(),
  handoff: z.record(z.string(), z.unknown()).optional(),
  pendingAcknowledgment: z.record(z.string(), z.unknown()).optional(),
  failures: z.array(z.string()),
  diagnostic: z.string().optional(),
});
export const prWorkerKey = (namespace: string, proposalId: string) =>
  `native-pr-worker/${digest([namespace, proposalId])}`;

/**
 * #92: the pushed post-PR head reviewed by exactly one typed clean follow-up
 * review. Evidence only; returns undefined when no host review covers the head.
 * A reused candidate pairs with its bound source operation's fix invocation.
 * Exported for tests.
 */
export function followupReviewerModelEvidence(
  store: WorkspaceNativeTickContext["store"],
  namespace: string,
  proposalId: string,
  head: string,
) {
  const index = z
    .array(z.string())
    .safeParse(
      store.read(`native-pr-followup-index/${digest(namespace)}`).value ?? [],
    );
  if (!index.success) return;
  const matches = index.data.flatMap((key) => {
    const record = prFollowupRecordSchema.safeParse(store.read(key).value);
    return record.success &&
      key === prFollowupKey(namespace, proposalId, record.data.operationId) &&
      record.data.proposalId === proposalId &&
      record.data.revision === head &&
      record.data.revision !== record.data.expectedHead &&
      ["pushed", "acknowledged"].includes(record.data.state)
      ? [record.data]
      : [];
  });
  if (!matches.length) return;
  if (matches.length > 1)
    return reviewerModelFamilyReadinessEvidence({
      revision: head,
      relationship: "unknown",
      evidenceDigest: digest(matches.map((record) => record.operationId)),
    });
  const record = matches[0]!;
  const contract = postPrReviewContractSchema.safeParse(record.reviewContract);
  const classified = contract.success
    ? classifyPostPrReview(record.review, contract.data.envelopeDigest)
    : undefined;
  if (
    !contract.success ||
    !classified?.clean ||
    digest(classified.verdict) !== digest(record.reviewVerdict ?? null)
  )
    return;
  const binding = {
    operationId: record.operationId,
    reviewInvocation: `pr-review-${record.operationId}`,
    envelopeDigest: contract.data.envelopeDigest,
  };
  const unknown = () =>
    reviewerModelFamilyReadinessEvidence({
      revision: head,
      relationship: "unknown",
      evidenceDigest: digest(binding),
    });
  try {
    const models = prFollowupReviewModelSchema.safeParse(
      store.read(
        prFollowupReviewModelKey(
          namespace,
          proposalId,
          record.operationId,
          head,
        ),
      ).value,
    );
    if (
      !models.success ||
      models.data.reviewInvocation !== binding.reviewInvocation ||
      models.data.revision !== head
    )
      return unknown();
    const reuse = record.candidateReuse;
    let fixOperation: string | undefined = record.operationId;
    if (reuse) {
      const source = prFollowupRecordSchema.safeParse(
        store.read(reuse.sourceKey).value,
      );
      fixOperation =
        reuse.revision === head &&
        source.success &&
        reuse.sourceKey ===
          prFollowupKey(namespace, proposalId, source.data.operationId) &&
        source.data.proposalId === proposalId &&
        source.data.revision === reuse.revision &&
        digest(source.data.fix) === digest(reuse.fix)
          ? source.data.operationId
          : undefined;
    }
    const relationship =
      fixOperation &&
      models.data.implementerInvocation === `pr-fix-${fixOperation}`
        ? relateReviewModels(models.data.implementer, models.data.reviewer)
        : "unknown";
    if (relationship === "unknown" || models.data.relationship !== relationship)
      return unknown();
    return reviewerModelFamilyReadinessEvidence({
      revision: head,
      relationship,
      evidenceDigest: digest({ ...binding, models: models.data }),
    });
  } catch {
    process.emitWarning(
      "Optional post-PR reviewer model evidence could not be read",
    );
    return unknown();
  }
}

function initialReviewerModelEvidence(
  context: WorkspaceNativeTickContext,
  { proposal, task, catalog }: ReturnType<typeof readNativeDispatchBinding>,
  registrationKey: string,
  repository: string,
  targetBranch: string,
  pullRequest: number,
  head: string,
) {
  const { store, configuration } = context;
  const journal = new MultiProjectJournal(context.journalPath!);
  try {
    const publication = z
      .object({
        state: z.literal("completed"),
        intent: z.string().regex(/^[a-f0-9]{64}$/),
        receipt: z.object({
          revision: z.literal(head),
          pullRequest: z.literal(pullRequest),
          intent: z.string(),
          url: z.literal(
            `https://github.com/${repository}/pull/${pullRequest}`,
          ),
        }),
      })
      .safeParse(journal.readHostRecord(registrationKey).value);
    if (
      !publication.success ||
      publication.data.intent !== publication.data.receipt.intent
    )
      return;
    const proof = z
      .object({ readiness: publicationReadinessSchema })
      .safeParse(
        journal.readHostRecord(
          publicationReadinessKey(catalog.id, taskKey(task)),
        ).value,
      );
    let reviewDigest: string;
    let originalRequestDigest: string | undefined;
    let publicationConfigurationRevision = proposal.configurationRevision;
    let publicationConfigurationDigest: string | undefined;
    if (proof.success && proof.data.readiness.revision === head) {
      reviewDigest = proof.data.readiness.reviewDigest;
      originalRequestDigest = proof.data.readiness.requestDigest;
    } else {
      const authority = store.read(
        reviewedPublicationAuthorityKey(configuration.id, proposal.id, head),
      ).value;
      const parsed = z
        .object({
          schemaVersion: z.literal(1),
          trust: z.literal("trusted-local"),
          backendAttested: z.literal(false),
          configurationDigest: z.string().regex(/^[a-f0-9]{64}$/),
          approval: z.object({
            configurationRevision: z.number().int().positive(),
            proposalId: z.literal(proposal.id),
            revision: z.literal(head),
            reviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
          }),
        })
        .safeParse(authority);
      if (!parsed.success) return;
      const checkpoint = journal.checkpointState(
        catalog.id,
        `reviewed-publication:${digest(authority)}`,
        "change-request-registered",
      );
      if (
        checkpoint?.key !== taskKey(task) ||
        checkpoint.pullRequest !== pullRequest ||
        checkpoint.revision !== head ||
        checkpoint.changeRequestEvidence !== registrationKey
      )
        return;
      reviewDigest = parsed.data.approval.reviewDigest;
      publicationConfigurationRevision =
        parsed.data.approval.configurationRevision;
      publicationConfigurationDigest = parsed.data.configurationDigest;
    }
    const historicalStore = new OrchestrationWorkspaceStore(
      context.journalPath!,
    );
    try {
      const config = historicalStore.readConfigurationRevision(
        publicationConfigurationRevision,
      );
      if (
        !config ||
        config.id !== configuration.id ||
        (publicationConfigurationDigest &&
          digest(config) !== publicationConfigurationDigest) ||
        !config.discovery.some(
          (source) =>
            source.id === proposal.source.sourceId &&
            source.projectId === task.projectId &&
            source.hub.kind === "github" &&
            source.hub.repository === repository,
        ) ||
        !config.runtime.changeRequests?.some(
          (rule) =>
            rule.sourceId === proposal.source.sourceId &&
            rule.targetBranch === targetBranch,
        )
      )
        return;
    } finally {
      historicalStore.close();
    }
    const { source } = proposal;
    const review = readNativeReviewRecord(
      store,
      nativeReviewKey(
        configuration.id,
        `${source.sourceId}/${source.projectId}/${source.id}`,
      ),
    );
    const entry = review?.history.at(-1);
    if (
      review?.state !== "clean" ||
      review.revision !== head ||
      review.binding.proposalId !== proposal.id ||
      review.binding.proposalDigest !== proposal.digest ||
      review.binding.sourceRevision !== proposal.sourceRevision ||
      review.binding.configurationRevision !== proposal.configurationRevision ||
      (originalRequestDigest !== undefined &&
        review.binding.originalRequestDigest !== originalRequestDigest) ||
      digest(review) !== reviewDigest ||
      entry?.stage !== "review" ||
      entry.state !== "completed" ||
      entry.revision !== head ||
      entry.resultingRevision !== head ||
      entry.bindingDigest !== review.bindingDigest ||
      !hasCleanInitialReviewEvidence(review)
    )
      return;
    const binding = {
      publicationIntent: publication.data.intent,
      reviewDigest,
      invocation: entry.invocation,
    };
    const unknown = () =>
      reviewerModelFamilyReadinessEvidence({
        revision: head,
        relationship: "unknown",
        evidenceDigest: digest(binding),
      });
    try {
      const models = readNativeReviewModelDiversity(store, entry);
      const relationship = models.implementerInvocation
        ? relateReviewModels(models.implementer, models.reviewer)
        : "unknown";
      if (relationship === "unknown" || models.relationship !== relationship)
        return unknown();
      return reviewerModelFamilyReadinessEvidence({
        revision: head,
        relationship,
        evidenceDigest: digest({ ...binding, models }),
      });
    } catch {
      process.emitWarning(
        "Optional native reviewer model evidence could not be read",
      );
      return unknown();
    }
  } finally {
    journal.close();
  }
}

export function decodeNativePrObservation(stdout: string) {
  for (const match of stdout.matchAll(/^\s*\{/gm)) {
    let value: unknown;
    try {
      value = JSON.parse(stdout.slice(match.index).trim());
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    const result = observerResult.safeParse(value);
    if (result.success) return { ...result.data, nativeText: stdout };
  }
  throw new Error(
    "Native PR observer returned no complete structured result; acknowledgment outcome remains unknown",
  );
}

export type NativePrObserver = (request: {
  url: string;
  account: string;
  signal: AbortSignal;
  environment: NodeJS.ProcessEnv;
  acknowledgment?: Record<string, unknown>;
  /** Host-owned comment node IDs the watch must never hand off (#120). */
  ignoredThreadIds?: readonly string[];
  spawned(pid: number): void;
}) => Promise<ReturnType<typeof decodeNativePrObservation>>;

/** One native observer process owns polling; the worker never runs a parallel PR poller. */
export const observeNativePr: NativePrObserver = async (request) => {
  await new Promise<void>((resolve, reject) => {
    execFile(
      "git",
      ["rev-parse", "--git-dir"],
      { cwd: os.tmpdir(), windowsHide: true },
      (error) => {
        if (error?.code === 128) resolve();
        else
          reject(
            new Error(
              "Native PR observer requires a verified non-repository working directory",
            ),
          );
      },
    );
  });
  const args = [
    "finish-pr",
    request.url,
    "--json",
    "--github-account",
    request.account,
    "--review-comments",
    "fix",
    "--full-instructions",
  ];
  for (const thread of request.ignoredThreadIds ?? []) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_=+/-]{3,199}$/.test(thread))
      throw new Error("Invalid ignored native thread ID");
    args.push("--ignored-thread", thread);
  }
  if (request.acknowledgment) {
    const ack = z
      .object({
        snapshotToken: z.string(),
        completedThreadIds: z.array(z.union([z.string(), z.number()])),
        deferredThreadIds: z.array(z.union([z.string(), z.number()])),
        ownReplies: z.array(
          z.object({
            threadId: z.union([z.string(), z.number()]),
            commentId: z.union([z.string(), z.number()]),
          }),
        ),
        policyKeys: z.array(z.string()).optional(),
      })
      .parse(request.acknowledgment);
    args.push("--acknowledge-snapshot", ack.snapshotToken);
    for (const thread of ack.completedThreadIds)
      args.push("--completed-thread", String(thread));
    for (const thread of ack.deferredThreadIds)
      args.push("--deferred-thread", String(thread));
    for (const reply of ack.ownReplies)
      args.push("--own-reply", `${reply.threadId}:${reply.commentId}`);
    for (const policy of ack.policyKeys ?? [])
      args.push("--acknowledged-policy", policy);
  }
  return new Promise((resolve, reject) => {
    // Outside the source repository, Agency observes only; it cannot mechanically merge/push a target update.
    const child = spawn(
      process.platform === "win32" ? "agency.exe" : "agency",
      args,
      {
        cwd: os.tmpdir(),
        env: request.environment,
        signal: request.signal,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    let failure: Error | undefined;
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (Buffer.byteLength(output) > 8 * 1024 * 1024) {
        failure = new Error(
          "Native PR evidence exceeded bounded transport; retain journal for reconciliation",
        );
        child.kill();
      }
    });
    child.stderr.resume();
    child.on("spawn", () => {
      try {
        if (!child.pid) throw new Error("Native observer PID unavailable");
        request.spawned(child.pid);
      } catch (error) {
        failure =
          error instanceof Error
            ? error
            : new Error("Observer ownership persistence failed");
        child.kill();
      }
    });
    child.on("error", (error) => {
      failure = error;
    });
    child.on("close", (code) => {
      if (failure) {
        reject(failure);
        return;
      }
      if (code !== 0 && code !== 76) {
        reject(
          new Error(
            `Native PR observer exited ${code}; no acknowledgment inferred`,
          ),
        );
        return;
      }
      try {
        resolve(decodeNativePrObservation(output));
      } catch (error) {
        reject(error);
      }
    });
  });
};

function processGone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH")
      return true;
    return false;
  }
}

/**
 * ADO follow-up is readiness-only (#35 slice 5): validate the exact head once,
 * observe read-only and retain the record. No feedback repair, push, comment,
 * thread, vote, completion or merge.
 */
async function runAdoPrReadinessPass(
  context: WorkspaceNativeTickContext,
  proposalId: string,
  adoTransport: OrchestrationDiscoveryTransport | undefined,
  input: {
    binding: ReturnType<typeof readNativeDispatchBinding>;
    source: WorkspaceNativeTickContext["configuration"]["discovery"][number];
    rule:
      | NonNullable<
          WorkspaceNativeTickContext["configuration"]["runtime"]["changeRequests"]
        >[number]
      | undefined;
    controlChanged: () => boolean;
    signal: AbortSignal;
  },
) {
  const { configuration: config, store } = context;
  const { binding, source, rule, signal } = input;
  const { proposal, task, catalog } = binding;
  const policy = rule?.followup?.readiness?.ado;
  if (
    source.hub.kind !== "ado" ||
    source.authentication?.kind !== "azure-cli" ||
    rule?.followup?.reviewComments !== "none" ||
    !policy
  )
    throw new Error(
      "ADO PR follow-up requires the readiness-only Azure CLI policy",
    );
  const journal = new MultiProjectJournal(context.journalPath!);
  let pullRequest: number | undefined;
  try {
    pullRequest = journal
      .states(catalog.id)
      .find((state) => state.key === taskKey(task))?.pullRequest;
  } finally {
    journal.close();
  }
  if (!pullRequest || !rule.followup!.pullRequests.includes(pullRequest))
    return { state: "disabled" as const };
  if (input.controlChanged())
    return {
      state: "paused" as const,
      diagnostic: "Service control changed; no ADO readiness observation",
    };
  const project = catalog.projects.find((value) => value.id === task.projectId);
  if (
    !project ||
    project.hub.kind !== "ado" ||
    project.hub.organization !== source.hub.organization ||
    project.hub.project !== source.hub.project ||
    project.hub.repository !== source.hub.repository
  )
    throw new Error("Readiness requires the exact bound project");
  const transport =
    adoTransport ??
    createOrchestrationAzureCliReadTransport(source.authentication);
  const read = adoReadinessTransport(transport);
  const prUrl = `https://dev.azure.com/${encodeURIComponent(source.hub.organization)}/${encodeURIComponent(source.hub.project)}/_apis/git/repositories/${encodeURIComponent(source.hub.repository)}/pullrequests/${pullRequest}?api-version=7.1`;
  const prSchema = z.object({
    status: z.string(),
    lastMergeSourceCommit: z.object({ commitId: z.string() }),
    sourceRefName: z.string(),
    targetRefName: z.string(),
  });
  const current = async () =>
    prSchema.parse(
      await read(
        prUrl,
        AbortSignal.any([signal, AbortSignal.timeout(policy.deadlineMs)]),
      ),
    );
  let pr;
  try {
    pr = await current();
  } catch {
    signal.throwIfAborted();
    return {
      state: "waiting" as const,
      diagnostic: "ADO PR head unobservable; readiness not evaluated",
    };
  }
  if (pr.status === "completed")
    return { state: "merged" as const, diagnostic: "ADO PR completed" };
  if (pr.status !== "active")
    return {
      state: "blocked" as const,
      diagnostic: `ADO PR is ${pr.status}; readiness not evaluated`,
    };
  if (
    pr.sourceRefName !== `refs/heads/${task.branch}` ||
    pr.targetRefName !== `refs/heads/${rule.targetBranch}`
  )
    return {
      state: "blocked" as const,
      diagnostic:
        "ADO PR branch binding differs from the registered change request",
    };
  const head = pr.lastMergeSourceCommit.commitId;
  const step = await runNativeAdoPrReadinessStep({
    store,
    namespace: config.id,
    proposalId,
    project: { ...project, hub: { ...project.hub, pullRequest } },
    transport,
    headRevision: head,
    headRef: task.branch,
    baseRef: rule.targetBranch,
    authorizedApprovers: policy.authorizedApprovers,
    deadlineMs: policy.deadlineMs,
    signal,
    validate: (revision) =>
      runNativeLocalValidation({
        configuration: config,
        proposalId: `${proposal.id}/pr-ready/${revision}`,
        projectId: project.id,
        repositoryRoot: project.repositoryRoot,
        revision,
        signal,
        store,
        assertCurrent: async () => {
          if ((await current()).lastMergeSourceCommit.commitId !== revision)
            throw new Error("PR head changed before readiness validation");
        },
        write(validationKey, value, kind) {
          const held = store.read(validationKey);
          if (
            !store.compareAndSwap(validationKey, held.version, value, {
              kind,
              at: new Date().toISOString(),
            })
          )
            throw new Error("Readiness validation conflict");
        },
      }),
  });
  // Readiness is an observation; it never approves, merges or closes.
  return {
    state:
      step.readiness.state === "ready"
        ? ("ready" as const)
        : ("waiting" as const),
    diagnostic:
      step.readiness.state === "ready"
        ? "Exact-head readiness observed; human approval remains the only merge gate"
        : "ADO readiness observed; PR is not declared complete",
    readiness: step.readiness,
    readinessComment: step.comment,
  };
}

export async function runWorkspacePrWorker(
  context: WorkspaceNativeTickContext,
  proposalId: string,
  options: {
    github?: GithubWorkflowTransport;
    invoke?: typeof run;
    observe?: NativePrObserver;
    push?: (
      revision: string,
      branch: string,
      signal: AbortSignal,
    ) => Promise<void>;
    checkFeedback?: typeof checkNativePrFeedback;
    /** Identity-bound ADO read transport; defaults to the source's Azure CLI identity. */
    ado?: OrchestrationDiscoveryTransport;
  } = {},
) {
  if (!context.journalPath)
    throw new Error("Worker PR loop requires canonical durable workspace");
  const { configuration: config, store } = context;
  const signal = context.settlementSignal ?? context.signal;
  const controlGuard = store
    .guards?.()
    .find((guard) => guard.key.startsWith("service-control/"));
  const controlChanged = () => {
    if (!controlGuard) return false;
    const current = store.read(controlGuard.key);
    return (
      current.version !== controlGuard.version ||
      digest(current.value) !== controlGuard.valueDigest
    );
  };
  const binding = readNativeDispatchBinding(store, config.id, proposalId);
  const { proposal, task, catalog } = binding;
  const source = config.discovery.find(
    (value) => value.id === proposal.source.sourceId,
  );
  const rule = config.runtime.changeRequests?.find(
    (value) => value.sourceId === source?.id,
  );
  if (source?.hub.kind === "ado")
    return runAdoPrReadinessPass(context, proposalId, options.ado, {
      binding,
      source,
      rule,
      controlChanged,
      signal,
    });
  if (
    source?.hub.kind !== "github" ||
    source.authentication?.kind !== "github-cli"
  )
    throw new Error(
      "Worker PR observation requires the exact GitHub source account",
    );
  const authentication = source.authentication;
  const api = options.github ?? githubWorkflowTransport;
  const endpoint = `repos/${source.hub.repository}`;
  const journal = new MultiProjectJournal(context.journalPath);
  let taskState;
  try {
    taskState = journal
      .states(catalog.id)
      .find((state) => state.key === taskKey(task));
  } finally {
    journal.close();
  }
  const pullRequest = taskState?.pullRequest;
  if (!pullRequest || !rule?.followup?.pullRequests.includes(pullRequest))
    return { state: "disabled" as const };
  const key = prWorkerKey(config.id, proposalId);
  const previous = store.read(key);
  let version = previous.version;
  let watch =
    previous.value === null
      ? {
          configurationDigest: digest(config),
          proposalId,
          pullRequest,
          state: "interrupted" as const,
          failures: [],
        }
      : watchSchema.parse(previous.value);
  if (watch.configurationDigest !== digest(config))
    throw new Error(
      "Retained PR worker policy changed; explicit reconciliation required",
    );
  if (
    watch.state === "observing" &&
    (!watch.childPid ||
      watch.observerHostname !== os.hostname() ||
      !processGone(watch.childPid))
  )
    throw new Error(
      "Prior native PR observer may still be alive; refuse a second owner",
    );
  const write = () => {
    if (
      !store.compareAndSwap(key, version, watch, {
        kind: `native-pr-worker-${watch.state}`,
        at: new Date().toISOString(),
      })
    )
      throw new Error("Worker PR cursor ownership changed");
    version++;
  };
  const currentPrSchema = z.object({
    state: z.literal("open"),
    merged: z.literal(false),
    draft: z.boolean(),
    mergeable: z.boolean().nullable(),
    head: z.object({
      sha: z.string(),
      ref: z.literal(task.branch),
      repo: z.object({
        full_name: z.literal(
          source.hub.kind === "github" ? source.hub.repository : "",
        ),
      }),
    }),
    base: z.object({ sha: z.string(), ref: z.literal(rule.targetBranch) }),
  });
  const current = async () =>
    currentPrSchema.parse(
      await api(
        `${endpoint}/pulls/${pullRequest}`,
        "GET",
        undefined,
        signal,
        authentication,
      ),
    );
  const command = (input: Record<string, unknown>) =>
    runWorkspacePrFollowup(
      context.journalPath!,
      {
        proposalId,
        operationId: watch.operationId!,
        ...input,
      },
      {
        context,
        signal,
        github: api,
        invoke: options.invoke,
        push: options.push,
        checkFeedback: options.checkFeedback,
      },
    );
  try {
    for (;;) {
      signal.throwIfAborted();
      if (controlChanged())
        return {
          state: "paused" as const,
          diagnostic:
            "Service control changed; admitted phase settled, no new work admitted",
        };
      if (watch.state === "blocked")
        return { state: watch.state, diagnostic: watch.diagnostic };
      if (
        watch.state === "handoff" &&
        watch.handoff?.outcome === "handed_off"
      ) {
        if (!watch.operationId || !watch.observedHead)
          throw new Error("Native handoff lacks its exact admission cursor");
        const existing = store.read(
          prFollowupKey(config.id, proposalId, watch.operationId),
        );
        if (existing.value === null) {
          const fresh = await current();
          if (fresh.head.sha !== watch.observedHead)
            throw new Error("Source changed since native handoff");
          try {
            await command({
              action: "begin",
              expectedHead: fresh.head.sha,
              targetRevision: fresh.base.sha,
              handoff: watch.handoff,
              ...(watch.repairLocalHead
                ? { localHead: watch.repairLocalHead }
                : {}),
              plan: `Evaluate every native conflict/review finding against the approved PR scope. Preserve existing source changes. Resolve only reported target conflicts by merging the target, fix in-scope defects, run registered acceptance and obtain a fresh separate native review before ordinary publication. No PR merge, ready transition or auto-merge.\n${watch.repairReason ?? ""}`,
            });
          } catch (error) {
            if (
              !(
                error instanceof Error &&
                error.message.includes("cycle limit reached")
              )
            )
              throw error;
            watch = { ...watch, state: "blocked", diagnostic: error.message };
            write();
            return { state: watch.state, diagnostic: watch.diagnostic };
          }
        }
        watch = { ...watch, state: "work" };
        write();
        continue;
      }
      if (watch.state === "work" || watch.state === "effects") {
        const workKey = prFollowupKey(
          config.id,
          proposalId,
          watch.operationId!,
        );
        const record = prFollowupRecordSchema.parse(store.read(workKey).value);
        if (record.state === "blocked" && record.revision) {
          const review = z
            .object({
              kind: z.literal("completed"),
              findings: z.array(z.string()),
            })
            .safeParse(record.review);
          const validation = z
            .object({
              state: z.literal("failed"),
              evaluatedScope: z.number().positive(),
            })
            .safeParse(record.validation);
          if (
            (review.success && review.data.findings.length) ||
            validation.success
          ) {
            const reason = review.success
              ? review.data.findings.join("\n")
              : JSON.stringify(record.validation);
            const signature = digest(
              reason.replace(/\b[a-f0-9]{7,64}\b|\b\d+\b/gi, "#").trim(),
            );
            if (watch.failures.includes(signature)) {
              watch = {
                ...watch,
                state: "blocked",
                diagnostic:
                  "Repeated normalized post-PR failure; scoped human investigation required",
              };
              write();
              return { state: watch.state, diagnostic: watch.diagnostic };
            }
            watch = {
              ...watch,
              state: "handoff",
              operationId: randomUUID(),
              failures: [...watch.failures, signature],
              repairLocalHead: record.revision,
              repairReason: `Address actual retained local validation/review evidence:\n${reason}`,
            };
            write();
            continue;
          }
        }
        if (record.state === "reserved") {
          if (record.candidateReuse) {
            await command({
              action: "review",
              revision: record.candidateReuse.revision,
            });
            continue;
          }
          await command({ action: "plan" });
          continue;
        }
        if (record.state === "planned") {
          if (capturedNativeThreadIds(record.handoff).length)
            readNativePrThreadPlan(record.handoff, record.nativePlan);
          await command({ action: "fix" });
          continue;
        }
        if (record.state === "fixed") {
          await command({ action: "review", revision: record.revision });
          continue;
        }
        if (record.state === "reviewed" || record.state === "push-reserved") {
          await command({ action: "push", revision: record.revision });
          continue;
        }
        if (record.state === "pushed") {
          if (
            z
              .object({ snapshotToken: z.string() })
              .safeParse(record.handoff.feedback).success
          ) {
            watch = { ...watch, state: "effects" };
            write();
            const acknowledgment = await settleNativePrFeedback({
              context,
              proposalId,
              operationId: watch.operationId!,
              repository: source.hub.repository,
              pullRequest,
              revision: record.revision!,
              account: authentication,
              draft: record.draft ?? rule.draft,
              issueId: proposal.source.id,
              handoff: record.handoff,
              nativePlan: record.nativePlan,
              api,
              check: options.checkFeedback,
            });
            watch = { ...watch, pendingAcknowledgment: acknowledgment };
            write();
          }
          watch = { ...watch, state: "interrupted" };
          write();
        } else {
          watch = {
            ...watch,
            state: "blocked",
            diagnostic: `Post-PR ${record.state}: retained phase/usage evidence requires reconciliation; never replay admitted work`,
          };
          write();
          return { state: watch.state, diagnostic: watch.diagnostic };
        }
      }
      const pr = await current();
      const {
        childPid: _previousPid,
        observerHostname: _previousHost,
        ...nextObservation
      } = watch;
      watch = {
        ...nextObservation,
        state: "observing",
        observedHead: pr.head.sha,
      };
      write();
      const result = await (options.observe ?? observeNativePr)({
        url: `https://github.com/${source.hub.repository}/pull/${pullRequest}`,
        account: authentication.account,
        signal: context.signal,
        environment: options.observe
          ? {}
          : await createGithubAccountEnvironment(authentication)(
              context.signal,
            ),
        acknowledgment: watch.pendingAcknowledgment,
        // #120: the host's own readiness comment is never reviewer feedback.
        ignoredThreadIds: readHostReadinessCommentIds(
          store,
          config.id,
          proposalId,
          pullRequest,
        ),
        spawned(pid) {
          watch = { ...watch, childPid: pid, observerHostname: os.hostname() };
          write();
        },
      });
      if (controlChanged())
        return {
          state: "paused" as const,
          diagnostic:
            "Observation ended after control change; retained native journal/acknowledgment is authoritative",
        };
      if (watch.operationId) {
        const completed = prFollowupRecordSchema.parse(
          store.read(prFollowupKey(config.id, proposalId, watch.operationId))
            .value,
        );
        if (completed.state === "pushed")
          await command({
            action: "acknowledge",
            ...(watch.pendingAcknowledgment
              ? { acknowledgment: watch.pendingAcknowledgment }
              : {}),
            receipt: result,
          });
      }
      if (
        watch.pendingAcknowledgment &&
        result.feedback.acknowledgedSnapshotToken ===
          watch.pendingAcknowledgment.snapshotToken
      ) {
        const { pendingAcknowledgment: _, ...settled } = watch;
        watch = settled;
      }
      let hostOwnedThreadIds = readHostReadinessCommentIds(
        store,
        config.id,
        proposalId,
        pullRequest,
      );
      let hostOnly: string | undefined;
      if (
        result.outcome === "handed_off" &&
        referencedNativeThreadIds(result).length
      ) {
        try {
          // GET-only, and only when a lost create receipt or node ID is unsettled.
          hostOwnedThreadIds = await settleHostReadinessCommentIds({
            store,
            namespace: config.id,
            proposalId,
            repository: source.hub.repository,
            pullRequest,
            api,
            account: authentication,
            signal,
          });
          if (
            referencedNativeThreadIds(result).every((id) =>
              hostOwnedThreadIds.includes(id),
            )
          )
            hostOnly =
              "Native handoff referenced only the host's own readiness comment; not admitted as feedback";
        } catch {
          signal.throwIfAborted();
          hostOnly =
            "Host readiness comment identity could not be settled; handoff not admitted, re-observed next pass";
        }
      }
      const {
        repairLocalHead: _repairHead,
        repairReason: _repairReason,
        ...settledWatch
      } = watch;
      if (hostOnly) {
        // No repair, reply, resolution or acknowledgment; the next watch ignores it.
        watch = {
          ...settledWatch,
          state: "interrupted",
          handoff: { ...result, hostOwnedThreadIds },
          diagnostic: hostOnly,
        };
        write();
        return { state: "interrupted" as const, diagnostic: hostOnly };
      }
      watch = {
        ...settledWatch,
        state: result.outcome === "handed_off" ? "handoff" : "interrupted",
        handoff: { ...result, hostOwnedThreadIds },
        ...(result.outcome === "handed_off"
          ? { operationId: randomUUID() }
          : {}),
      };
      write();
      if (result.outcome !== "handed_off") {
        const readinessPolicy = rule.followup.readiness;
        if (
          readinessPolicy &&
          result.outcome !== "merged" &&
          !watch.pendingAcknowledgment
        ) {
          const project = catalog.projects.find(
            (value) => value.id === task.projectId,
          );
          if (!project || source.hub.kind !== "github")
            throw new Error("Readiness requires the exact bound project");
          const raw = await api(
            `${endpoint}/pulls/${pullRequest}`,
            "GET",
            undefined,
            signal,
            authentication,
          );
          const { head } = z
            .object({ head: z.object({ sha: z.string() }) })
            .parse(raw);
          let reviewerModelBinding: Parameters<
            typeof runNativePrReadinessStep
          >[0]["reviewerModelBinding"] = false;
          if (currentPrSchema.safeParse(raw).success) {
            try {
              const evidence =
                (taskState?.changeRequestEvidence
                  ? initialReviewerModelEvidence(
                      context,
                      binding,
                      taskState.changeRequestEvidence,
                      source.hub.repository,
                      rule.targetBranch,
                      pullRequest,
                      head.sha,
                    )
                  : undefined) ??
                followupReviewerModelEvidence(
                  store,
                  config.id,
                  proposalId,
                  head.sha,
                );
              if (evidence) {
                reviewerModelBinding = {
                  headRef: task.branch,
                  baseRef: rule.targetBranch,
                  headRepository: source.hub.repository,
                  ...(evidence.outcome === "unknown"
                    ? { showUnknown: true }
                    : {}),
                };
                if (evidence.outcome !== "unknown")
                  writePrReadinessEvidence(
                    store,
                    config.id,
                    proposalId,
                    evidence,
                  );
              }
            } catch {
              process.emitWarning(
                "Optional native reviewer model readiness evidence could not be attached",
              );
            }
          }
          if (readinessPolicy.failBeforeFix)
            // Display-only evidence; it cannot change readiness state.
            await produceFailBeforeFixReadinessEvidence({
              store,
              namespace: config.id,
              proposalId,
              policy: readinessPolicy.failBeforeFix,
              checks: (config.runtime.localValidation ?? []).filter(
                (check) => check.projectId === project.id,
              ),
              repositoryRoot: project.repositoryRoot,
              targetRevision: z
                .object({ base: z.object({ sha: z.string() }).optional() })
                .parse(raw).base?.sha,
              headRevision: head.sha,
              labels: proposal.source.labels,
              signal,
              assertHead: async () => {
                if ((await current()).head.sha !== head.sha)
                  throw new Error(
                    "PR head changed during fail-before-fix proof",
                  );
              },
              ensureRevisions: async (revisions) => {
                const git = (
                  args: string[],
                  env: NodeJS.ProcessEnv = process.env,
                ) =>
                  new Promise<void>((resolve, reject) =>
                    execFile(
                      "git",
                      ["-C", project.repositoryRoot, ...args],
                      { env, signal, windowsHide: true, timeout: 120000 },
                      (error) => (error ? reject(error) : resolve()),
                    ),
                  );
                const missing: string[] = [];
                for (const revision of revisions)
                  await git(["cat-file", "-e", `${revision}^{commit}`]).catch(
                    () => missing.push(revision),
                  );
                if (!missing.length) return;
                // Same account-bound, credential-isolated fetch as conflict repair.
                await git(
                  [
                    "-c",
                    "credential.helper=",
                    "-c",
                    "credential.helper=!gh auth git-credential",
                    "fetch",
                    "--no-tags",
                    `https://github.com/${source.hub.repository}.git`,
                    ...missing,
                  ],
                  await createGithubAccountEnvironment(authentication)(signal),
                );
              },
            });
          const step = await runNativePrReadinessStep({
            store,
            namespace: config.id,
            proposalId,
            project: {
              ...project,
              hub: {
                kind: "github",
                repository: source.hub.repository,
                pullRequest,
              },
            },
            api,
            account: authentication,
            headRevision: head.sha,
            reviewerModelBinding,
            ...(readinessPolicy.risk !== false
              ? (() => {
                  const base = z
                    .object({
                      base: z.object({ sha: z.string() }).optional(),
                    })
                    .safeParse(raw);
                  return base.success && base.data.base
                    ? { riskTargetRevision: base.data.base.sha }
                    : {};
                })()
              : {}),
            comment: readinessPolicy.comment,
            ...(readinessPolicy.unprotectedTarget
              ? { unprotectedTarget: readinessPolicy.unprotectedTarget }
              : {}),
            signal,
            validate: (revision) =>
              runNativeLocalValidation({
                configuration: config,
                proposalId: `${proposal.id}/pr-ready/${revision}`,
                projectId: project.id,
                repositoryRoot: project.repositoryRoot,
                revision,
                signal,
                store,
                assertCurrent: async () => {
                  if ((await current()).head.sha !== revision)
                    throw new Error(
                      "PR head changed before readiness validation",
                    );
                },
                write(validationKey, value, kind) {
                  const held = store.read(validationKey);
                  if (
                    !store.compareAndSwap(validationKey, held.version, value, {
                      kind,
                      at: new Date().toISOString(),
                    })
                  )
                    throw new Error("Readiness validation conflict");
                },
              }),
          });
          // Readiness is an observation; it never approves, merges or closes.
          return {
            state:
              step.readiness.state === "ready"
                ? ("ready" as const)
                : result.outcome,
            diagnostic:
              step.readiness.state === "ready"
                ? "Exact-head readiness observed; human approval remains the only merge gate"
                : "Native observation ended; PR is not declared complete",
            readiness: step.readiness,
            readinessComment: step.comment,
          };
        }
        return {
          state: result.outcome,
          diagnostic: "Native observation ended; PR is not declared complete",
        };
      }
    }
  } catch (error) {
    if (
      controlChanged() &&
      context.signal.aborted &&
      watch.state === "observing" &&
      watch.childPid &&
      processGone(watch.childPid)
    )
      return {
        state: "paused" as const,
        diagnostic:
          "Paused native observer exited; retained journal is resumable",
      };
    if (
      signal.aborted &&
      watch.state === "observing" &&
      (!watch.childPid || processGone(watch.childPid))
    ) {
      watch = {
        ...watch,
        state: "interrupted",
        diagnostic:
          "Worker execution window ended; native observer exited, exact pending acknowledgment retained",
      };
      write();
      return { state: watch.state, diagnostic: watch.diagnostic };
    }
    throw error;
  }
}
