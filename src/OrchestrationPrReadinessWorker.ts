import { z } from "zod";
import type {
  GitHubUnprotectedTarget,
  OrchestrationHubTransport,
} from "./MultiProjectHubs.js";
import { digest, type OrchestrationProject } from "./MultiProjectProtocol.js";
import type { GithubAccountAuthentication } from "./OrchestrationGithubAccount.js";
import type { GithubWorkflowTransport } from "./OrchestrationGithubWorkflow.js";
import type { OrchestrationIntakeStore } from "./OrchestrationProposal.js";
import type { OrchestrationDiscoveryTransport } from "./OrchestrationDiscovery.js";
import {
  failBeforeFixReadinessEvidence,
  observeAdoPrReadiness,
  observeGitHubPrReadiness,
  prReadinessAgentEvidenceSchema,
  prReadinessRecordSchema,
  renderPrReadinessLines,
  type PrReadinessAgentEvidence,
  type PrReadinessEvidenceBinding,
  type PrReadinessRecord,
} from "./OrchestrationPrReadiness.js";
import {
  classifyFailBeforeFixTask,
  notAssessedFailBeforeFixProof,
  runFailBeforeFixProof,
  unknownFailBeforeFixProof,
  type FailBeforeFixProof,
} from "./OrchestrationFailBeforeFix.js";
import { readPrRiskRecord } from "./OrchestrationPrRiskLane.js";
import type {
  failBeforeFixPolicySchema,
  workspaceLocalValidationSchema,
} from "./OrchestrationWorkspaceContract.js";

/**
 * Native post-PR readiness wiring (#35 slice 2). Observes exact-head readiness,
 * retains it additively, and maintains one host-owned evidence comment. It
 * never approves, merges, closes, marks ready-for-review or repairs.
 */
const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);

export const prReadinessKey = (
  namespace: string,
  proposalId: string,
  pullRequest: number,
) => `native-pr-readiness/${digest([namespace, proposalId, pullRequest])}`;

/** Producer slot for #90/#92: one evidence item per exact head and kind. */
export const prReadinessEvidenceKey = (
  namespace: string,
  proposalId: string,
  headRevision: string,
  kind: PrReadinessAgentEvidence["kind"],
) =>
  `native-pr-readiness-evidence/${digest([namespace, proposalId, headRevision, kind])}`;

const kinds = prReadinessAgentEvidenceSchema.shape.kind.options;

/** Write-once per head and kind; differing evidence for the same slot is refused. */
export function writePrReadinessEvidence(
  store: OrchestrationIntakeStore,
  namespace: string,
  proposalId: string,
  evidence: PrReadinessAgentEvidence,
) {
  const item = prReadinessAgentEvidenceSchema.parse(evidence);
  const key = prReadinessEvidenceKey(
    namespace,
    proposalId,
    item.revision,
    item.kind,
  );
  const held = store.read(key);
  if (held.value !== null) {
    if (digest(held.value) === digest(item)) return;
    throw new Error("Different readiness evidence already retained for head");
  }
  if (
    !store.compareAndSwap(key, held.version, item, {
      kind: "native-pr-readiness-evidence",
      at: new Date().toISOString(),
    })
  )
    throw new Error("Readiness evidence write conflict");
}

/**
 * #90 producer for opted-in (host-declared bug-fix) PRs: runs the host proof
 * once per exact head and retains it as display-only readiness evidence. A
 * filled slot is never rerun, so a retained `unknown` stays retained. A head
 * that moves during the run discards the proof; an abort writes nothing.
 */
export async function produceFailBeforeFixReadinessEvidence(options: {
  store: OrchestrationIntakeStore;
  namespace: string;
  proposalId: string;
  policy: z.infer<typeof failBeforeFixPolicySchema>;
  /** The project's registered `runtime.localValidation` entries. */
  checks: readonly z.infer<typeof workspaceLocalValidationSchema>[];
  repositoryRoot: string;
  targetRevision: string | undefined;
  headRevision: string;
  /**
   * Labels from the human-approved proposal snapshot. Only read when the
   * policy declares `kindLabels`; otherwise every opted-in PR is a bug fix.
   */
  labels?: readonly string[];
  /** Throws when the PR head is no longer `headRevision`. */
  assertHead(): Promise<unknown>;
  /**
   * Makes both exact revisions available locally. A failure records nothing,
   * so a transient local gap is retried on the next pass, not kept as unknown.
   */
  ensureRevisions?(revisions: readonly string[]): Promise<unknown>;
  signal: AbortSignal;
  run?: typeof runFailBeforeFixProof;
}): Promise<"skipped" | "retained" | "recorded" | "discarded"> {
  const { store, namespace, proposalId, headRevision, signal } = options;
  if (!sha.safeParse(headRevision).success) return "skipped";
  const key = prReadinessEvidenceKey(
    namespace,
    proposalId,
    headRevision,
    "fail-before-fix",
  );
  if (store.read(key).value !== null) return "retained";
  const find = (labels: readonly string[]) =>
    labels.map((label) =>
      options.checks.find((check) => check.label === label),
    );
  const target = find(options.policy.targetChecks);
  const protectedChecks = find(options.policy.protectedChecks ?? []);
  const task = options.policy.kindLabels
    ? classifyFailBeforeFixTask(options.labels, options.policy.kindLabels)
    : ({ kind: "bug-fix" } as const);
  let proof: FailBeforeFixProof;
  if (task.kind === "unclassified")
    proof = unknownFailBeforeFixProof({ headRevision, reason: task.reason });
  else if (task.kind === "feature")
    proof = notAssessedFailBeforeFixProof({
      headRevision,
      reason: `feature task (label ${task.label})`.slice(0, 500),
    });
  else if ([...target, ...protectedChecks].some((check) => !check))
    proof = unknownFailBeforeFixProof({
      headRevision,
      reason: "proof check is not registered for the project",
    });
  else if (
    !options.targetRevision ||
    !sha.safeParse(options.targetRevision).success
  )
    proof = unknownFailBeforeFixProof({
      headRevision,
      reason: "pull request base revision is unavailable",
    });
  else {
    const targetRevision = options.targetRevision;
    try {
      await options.ensureRevisions?.([targetRevision, headRevision]);
    } catch {
      signal.throwIfAborted();
      return "skipped";
    }
    try {
      proof = await (options.run ?? runFailBeforeFixProof)({
        repositoryRoot: options.repositoryRoot,
        targetRevision,
        headRevision,
        kind: task.kind,
        proofTestFiles: { suffixes: options.policy.testFileSuffixes },
        targetChecks: target.map((check) => check!),
        protectedChecks: protectedChecks.map((check) => check!),
        signal,
      });
    } catch {
      signal.throwIfAborted();
      proof = unknownFailBeforeFixProof({
        headRevision,
        reason: "proof run failed; outcome unknown",
      });
    }
  }
  signal.throwIfAborted();
  try {
    await options.assertHead();
  } catch {
    signal.throwIfAborted();
    return "discarded";
  }
  try {
    writePrReadinessEvidence(
      store,
      namespace,
      proposalId,
      failBeforeFixReadinessEvidence(proof),
    );
  } catch (error) {
    // A concurrent producer already retained this head's proof; keep it.
    if (store.read(key).value !== null) return "retained";
    throw error;
  }
  return "recorded";
}

/** Reads only the current head's slots. Model telemetry is optional. */
export function readPrReadinessEvidence(
  store: Pick<OrchestrationIntakeStore, "read">,
  namespace: string,
  proposalId: string,
  headRevision: string,
): unknown[] {
  return kinds.flatMap((kind) => {
    const read = () =>
      store.read(
        prReadinessEvidenceKey(namespace, proposalId, headRevision, kind),
      ).value;
    if (kind === "reviewer-model-family") {
      try {
        const value = read();
        if (value === null) return [];
        const item = prReadinessAgentEvidenceSchema.safeParse(value);
        if (
          item.success &&
          item.data.kind === kind &&
          item.data.revision === headRevision &&
          ["same-family", "different-family", "unknown"].includes(
            item.data.outcome,
          )
        )
          return [item.data];
      } catch {
        // An optional slot cannot make the readiness observation fail.
      }
      process.emitWarning(
        "Optional native reviewer model readiness slot is unavailable or invalid",
      );
      return [];
    }
    const value = read();
    return value === null ? [] : [value];
  });
}

// GitHub GraphQL node ID (for example `IC_kwDO...`); never starts with `-`.
const nodeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_=+/-]{3,199}$/);
const commentSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("reserved"),
    operation: z.enum(["create", "update"]),
    id: z.number().int().positive().optional(),
    nodeId: nodeId.optional(),
    bodyDigest: hash,
  }),
  z.strictObject({
    state: z.literal("posted"),
    id: z.number().int().positive(),
    nodeId: nodeId.optional(),
    bodyDigest: hash,
  }),
  z.strictObject({
    state: z.literal("unknown"),
    reason: z.string().min(1),
    // A previously verified node ID stays host-owned after writes stop (#120).
    nodeId: nodeId.optional(),
  }),
]);
export const prReadinessRetainedSchema = z.strictObject({
  schemaVersion: z.literal(1),
  pullRequest: z.number().int().positive(),
  headRevision: sha.nullable(),
  previousHead: sha.nullable(),
  recordDigest: hash,
  record: prReadinessRecordSchema,
  comment: commentSchema.optional(),
});
export type PrReadinessRetained = z.infer<typeof prReadinessRetainedSchema>;

/** GET-only bridge from the account-bound workflow transport to hub reads. */
export function githubReadinessTransport(
  api: GithubWorkflowTransport,
  account: GithubAccountAuthentication,
): OrchestrationHubTransport {
  return (url, signal) => {
    if (!url.startsWith("/repos/"))
      throw new Error("Readiness reads only repository endpoints");
    return api(url.slice(1), "GET", undefined, signal, account);
  };
}

/** GET-only bridge from the identity-bound ADO read transport to hub reads. */
export function adoReadinessTransport(
  transport: OrchestrationDiscoveryTransport,
): OrchestrationHubTransport {
  return async (url, signal) => {
    if (!url.startsWith("https://dev.azure.com/"))
      throw new Error("Readiness reads only Azure DevOps endpoints");
    const response = await transport({ url, method: "GET" }, signal);
    // Any non-success is evidence the hub and readiness report as unknown.
    if (response.status < 200 || response.status > 299)
      throw new Error(`ADO readiness read failed with HTTP ${response.status}`);
    return response.body;
  };
}

/**
 * One ADO readiness observation (#35 slice 5). Validates the head once,
 * observes read-only and retains the record. No comment, thread, vote,
 * completion or merge call is made.
 */
export async function runNativeAdoPrReadinessStep(options: {
  store: OrchestrationIntakeStore;
  namespace: string;
  proposalId: string;
  project: OrchestrationProject;
  transport: OrchestrationDiscoveryTransport;
  headRevision: string;
  headRef: string;
  baseRef: string;
  authorizedApprovers: readonly string[];
  deadlineMs: number;
  validate(headRevision: string): Promise<unknown>;
  signal: AbortSignal;
}): Promise<{ readiness: PrReadinessRecord; comment: "disabled" }> {
  const { store, project, signal } = options;
  if (project.hub.kind !== "ado" || !project.hub.pullRequest)
    throw new Error("Native ADO readiness requires an exact ADO PR binding");
  const pullRequest = project.hub.pullRequest;
  const key = prReadinessKey(
    options.namespace,
    options.proposalId,
    pullRequest,
  );
  const held = store.read(key);
  const retained =
    held.value === null ? null : prReadinessRetainedSchema.parse(held.value);
  let localValidation: unknown;
  try {
    localValidation = sha.safeParse(options.headRevision).success
      ? await options.validate(options.headRevision)
      : { invalid: true };
  } catch {
    signal.throwIfAborted();
    localValidation = { invalid: true };
  }
  const readiness = await observeAdoPrReadiness({
    transport: adoReadinessTransport(options.transport),
    project,
    signal,
    localValidation,
    authorizedApprovers: options.authorizedApprovers,
    deadlineMs: options.deadlineMs,
    agentEvidence: readPrReadinessEvidence(
      store,
      options.namespace,
      options.proposalId,
      options.headRevision,
    ),
    expectations: {
      headRevision: options.headRevision,
      headRef: options.headRef,
      baseRef: options.baseRef,
    },
  });
  const next: PrReadinessRetained = {
    schemaVersion: 1,
    pullRequest,
    headRevision: readiness.headRevision,
    previousHead:
      retained?.headRevision && retained.headRevision !== readiness.headRevision
        ? retained.headRevision
        : (retained?.previousHead ?? null),
    recordDigest: digest(readiness),
    record: readiness,
  };
  if (
    digest(next) !== digest(retained) &&
    !store.compareAndSwap(key, held.version, next, {
      kind: `native-pr-readiness-${readiness.state}`,
      at: new Date().toISOString(),
    })
  )
    throw new Error("Readiness record ownership changed");
  return { readiness, comment: "disabled" };
}

const unsafe =
  /(?:gh[pousr]_[A-Za-z0-9]{20,}|Bearer [A-Za-z0-9._-]{20,}|-----BEGIN .*PRIVATE KEY)/;

export function renderPrReadinessComment(
  record: PrReadinessRecord,
  marker: string,
  previousHead: string | null,
  showUnknownReviewerModel = false,
) {
  return [
    "## Exact-head readiness",
    ...(previousHead && previousHead !== record.headRevision
      ? [
          `Supersedes readiness for previous head \`${previousHead}\`; that result no longer applies.`,
        ]
      : []),
    ...renderPrReadinessLines(record).map((line) => `- ${line}`),
    ...(showUnknownReviewerModel
      ? [
          "- Reviewer/implementer model family: unknown (evidence, not approval)",
        ]
      : []),
    "",
    "Evidence only. Human approval is the only merge gate. No approval, merge or close was performed.",
    "",
    marker,
  ].join("\n");
}

export interface NativePrReadinessStepOptions {
  store: OrchestrationIntakeStore;
  namespace: string;
  proposalId: string;
  project: OrchestrationProject;
  api: GithubWorkflowTransport;
  account: GithubAccountAuthentication;
  /** Host-read PR head before validation; readiness re-reads and binds it. */
  headRevision: string;
  reviewerModelBinding?:
    | false
    | (PrReadinessEvidenceBinding & {
        showUnknown?: boolean;
      });
  /** Host-registered exact-head local validation; a throw is never success. */
  validate(headRevision: string): Promise<unknown>;
  /**
   * PR base the host read for this head. When set, a retained #91 risk record
   * for exactly this head and base is attached as information only.
   */
  riskTargetRevision?: string;
  /** Trusted #151 opt-in for this exact repository/base without protection. */
  unprotectedTarget?: GitHubUnprotectedTarget;
  comment: boolean;
  signal: AbortSignal;
}

/**
 * One readiness observation. A new head recomputes the record; the retained
 * comment is edited in place to the new head. An uncertain create is resolved
 * only by exactly one marked comment from the source account, otherwise the
 * comment becomes `unknown` and is never written again by the host.
 */
export async function runNativePrReadinessStep(
  options: NativePrReadinessStepOptions,
): Promise<{ readiness: PrReadinessRecord; comment: string }> {
  const { store, project, api, account, signal } = options;
  if (project.hub.kind !== "github" || !project.hub.pullRequest)
    throw new Error("Native readiness requires an exact GitHub PR binding");
  const repository = project.hub.repository;
  const pullRequest = project.hub.pullRequest;
  const key = prReadinessKey(
    options.namespace,
    options.proposalId,
    pullRequest,
  );
  let held = store.read(key);
  const retained =
    held.value === null ? null : prReadinessRetainedSchema.parse(held.value);
  const persist = (value: PrReadinessRetained, kind: string) => {
    if (
      !store.compareAndSwap(key, held.version, value, {
        kind,
        at: new Date().toISOString(),
      })
    )
      throw new Error("Readiness record ownership changed");
    held = { ...held, version: held.version + 1, value };
  };
  let localValidation: unknown;
  try {
    localValidation = sha.safeParse(options.headRevision).success
      ? await options.validate(options.headRevision)
      : { invalid: true };
  } catch {
    signal.throwIfAborted();
    // Present but undecodable: the evaluator reports unknown, never passed.
    localValidation = { invalid: true };
  }
  let modelBound = false;
  const observed = await observeGitHubPrReadiness({
    transport: githubReadinessTransport(api, account),
    project,
    signal,
    localValidation,
    agentEvidence: readPrReadinessEvidence(
      store,
      options.namespace,
      options.proposalId,
      options.headRevision,
    ),
    expectations: { headRevision: options.headRevision },
    ...(options.unprotectedTarget
      ? { unprotectedTarget: options.unprotectedTarget }
      : {}),
    reviewerModelBinding: options.reviewerModelBinding,
    onReviewerModelBinding: () => {
      modelBound = true;
    },
  });
  // Local store read only; the risk lane is never awaited here.
  const risk =
    observed.headRevision && options.riskTargetRevision
      ? readPrRiskRecord(
          store,
          options.namespace,
          options.proposalId,
          pullRequest,
          observed.headRevision,
          options.riskTargetRevision,
        )
      : null;
  const readiness: PrReadinessRecord = risk
    ? prReadinessRecordSchema.parse({
        ...observed,
        risk: {
          tier: risk.tier,
          reason: risk.reason,
          headRevision: risk.headRevision,
          targetRevision: risk.targetRevision,
          mergeBase: risk.mergeBase,
        },
      })
    : observed;
  const previousHead =
    retained?.headRevision && retained.headRevision !== readiness.headRevision
      ? retained.headRevision
      : (retained?.previousHead ?? null);
  let next: PrReadinessRetained = {
    schemaVersion: 1,
    pullRequest,
    headRevision: readiness.headRevision,
    previousHead,
    recordDigest: digest(readiness),
    record: readiness,
    ...(retained?.comment ? { comment: retained.comment } : {}),
  };
  if (digest(next) !== digest(retained))
    persist(next, `native-pr-readiness-${readiness.state}`);
  if (!options.comment) return { readiness, comment: "disabled" };

  const showUnknownReviewerModel =
    modelBound &&
    !!options.reviewerModelBinding &&
    options.reviewerModelBinding.showUnknown === true &&
    readiness.state !== "stale" &&
    !readiness.agentEvidence.some(
      (item) => item.kind === "reviewer-model-family",
    );

  const endpoint = `repos/${repository}/issues`;
  const marker = prReadinessCommentMarker(
    options.namespace,
    options.proposalId,
    pullRequest,
  );
  const body = renderPrReadinessComment(
    readiness,
    marker,
    previousHead,
    showUnknownReviewerModel,
  );
  if (body.length > 62000 || unsafe.test(body))
    throw new Error("Readiness comment exceeds safe publication boundaries");
  const bodyDigest = digest(body);
  const mine = (login: string) =>
    login.toLowerCase() === account.account.toLowerCase();

  let comment = next.comment;
  if (comment?.state === "unknown") return { readiness, comment: "unknown" };
  const settled = await settleReadinessCommentEvidence(comment, {
    api,
    account,
    repository,
    pullRequest,
    marker,
    signal,
  });
  if (settled) {
    comment = settled;
    next = { ...next, comment };
    persist(next, "native-pr-readiness-comment-reconciled");
    if (comment.state === "unknown") return { readiness, comment: "unknown" };
  }
  if (comment?.state === "posted" && comment.bodyDigest === bodyDigest)
    return { readiness, comment: "current" };
  // An uncertain in-place edit is idempotent and may be repeated with the new body.
  const id = comment?.state === "posted" ? comment.id : comment?.id;
  const knownNodeId = comment?.nodeId;
  const operation = id ? "update" : "create";
  next = {
    ...next,
    comment: {
      state: "reserved",
      operation,
      ...(id ? { id } : {}),
      ...(knownNodeId ? { nodeId: knownNodeId } : {}),
      bodyDigest,
    },
  };
  persist(next, "native-pr-readiness-comment-reserved");
  const terminal = (reason: string, keepNodeId = true) => {
    next = {
      ...next,
      comment: {
        state: "unknown",
        reason,
        ...(keepNodeId && knownNodeId ? { nodeId: knownNodeId } : {}),
      },
    };
    persist(next, "native-pr-readiness-comment-unknown");
    return { readiness, comment: "unknown" };
  };
  let response: unknown;
  try {
    response = id
      ? await api(
          `${endpoint}/comments/${id}`,
          "PATCH",
          { body },
          signal,
          account,
        )
      : await api(
          `${endpoint}/${pullRequest}/comments`,
          "POST",
          { body },
          signal,
          account,
        );
  } catch (error) {
    signal.throwIfAborted();
    const status =
      error instanceof Error
        ? /\((403|404|429)\)/.exec(error.message)?.[1]
        : undefined;
    // A deleted comment cannot be edited again; stop writing.
    if (id && status === "404")
      return terminal(
        "Readiness comment was deleted on GitHub; no further writes",
        false,
      );
    // An HTTP error response to a create means nothing was created
    // (including transient 403/429 rate limits), so it can be retried.
    if (!id && status) {
      const { comment: _rejected, ...rest } = next;
      next = rest;
      persist(next, "native-pr-readiness-comment-rejected");
    }
    // Other failures keep the reservation: an uncertain create is settled by
    // its marker next pass, and an uncertain edit is retried idempotently.
    return { readiness, comment: "retry" };
  }
  const posted = postedCommentSchema.safeParse(response);
  if (
    !posted.success ||
    !mine(posted.data.user.login) ||
    posted.data.body !== body ||
    (id && posted.data.id !== id)
  )
    return terminal("Readiness comment write evidence mismatch; no repost");
  const writtenNodeId = nodeId.safeParse(posted.data.node_id);
  const recordedNodeId = writtenNodeId.success
    ? writtenNodeId.data
    : knownNodeId;
  next = {
    ...next,
    comment: {
      state: "posted",
      id: posted.data.id,
      ...(recordedNodeId ? { nodeId: recordedNodeId } : {}),
      bodyDigest,
    },
  };
  persist(next, "native-pr-readiness-comment-posted");
  return { readiness, comment: operation === "create" ? "posted" : "updated" };
}

const postedCommentSchema = z.object({
  id: z.number().int().positive(),
  node_id: z.string().optional(),
  body: z.string(),
  user: z.object({ login: z.string() }),
});

export const prReadinessCommentMarker = (
  namespace: string,
  proposalId: string,
  pullRequest: number,
) =>
  `<!-- sandcastle-pr-readiness:${digest([namespace, proposalId, pullRequest])} -->`;

type ReadinessComment = NonNullable<PrReadinessRetained["comment"]>;

/**
 * Settles the host comment's identity without writing to GitHub. A lost create
 * receipt is resolved only by exactly one marked comment from the source
 * account (otherwise `unknown`, never reposted). A posted comment without a
 * node ID is backfilled from a verified GET of that exact comment. Returns
 * `undefined` when nothing changes.
 */
async function settleReadinessCommentEvidence(
  comment: PrReadinessRetained["comment"],
  options: {
    api: GithubWorkflowTransport;
    account: GithubAccountAuthentication;
    repository: string;
    pullRequest: number;
    marker: string;
    signal: AbortSignal;
  },
): Promise<ReadinessComment | undefined> {
  const { api, account, signal, marker } = options;
  const endpoint = `repos/${options.repository}/issues`;
  const mine = (login: string) =>
    login.toLowerCase() === account.account.toLowerCase();
  if (comment?.state === "reserved" && comment.operation === "create") {
    const rows = z
      .array(postedCommentSchema)
      .parse(
        await api(
          `${endpoint}/${options.pullRequest}/comments?per_page=100`,
          "GET",
          undefined,
          signal,
          account,
        ),
      );
    const matches = rows.filter(
      (row) => mine(row.user.login) && row.body.includes(marker),
    );
    if (
      rows.length < 100 &&
      matches.length === 1 &&
      digest(matches[0]!.body) === comment.bodyDigest
    ) {
      const found = nodeId.safeParse(matches[0]!.node_id);
      return {
        state: "posted",
        id: matches[0]!.id,
        ...(found.success ? { nodeId: found.data } : {}),
        bodyDigest: comment.bodyDigest,
      };
    }
    return {
      state: "unknown",
      reason:
        "Prior readiness comment outcome is not exactly evidenced; no repost",
    };
  }
  if (
    (comment?.state === "posted" ||
      (comment?.state === "reserved" && comment.operation === "update")) &&
    comment.id &&
    !comment.nodeId
  ) {
    let row: z.infer<typeof postedCommentSchema>;
    try {
      row = postedCommentSchema.parse(
        await api(
          `${endpoint}/comments/${comment.id}`,
          "GET",
          undefined,
          signal,
          account,
        ),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.message.includes("(404)"))
        return {
          state: "unknown",
          reason: "Readiness comment was deleted on GitHub; no further writes",
        };
      // A transient backfill failure changes nothing; a later pass retries it.
      return undefined;
    }
    const found = nodeId.safeParse(row.node_id);
    // A comment's ID, author and node ID never change, so a mismatch is final.
    return row.id === comment.id &&
      mine(row.user.login) &&
      row.body.includes(marker) &&
      found.success
      ? { ...comment, nodeId: found.data }
      : {
          state: "unknown",
          reason: "Readiness comment identity mismatch; no further writes",
        };
  }
  return undefined;
}

/**
 * #120: node IDs of the host's own readiness comment, read from the local
 * store only. They are passed to the native observer as ignored threads and
 * are never admitted as reviewer feedback.
 */
export function readHostReadinessCommentIds(
  store: Pick<OrchestrationIntakeStore, "read">,
  namespace: string,
  proposalId: string,
  pullRequest: number,
): string[] {
  const parsed = prReadinessRetainedSchema.safeParse(
    store.read(prReadinessKey(namespace, proposalId, pullRequest)).value,
  );
  const comment = parsed.success ? parsed.data.comment : undefined;
  return comment?.nodeId ? [comment.nodeId] : [];
}

/**
 * Settles an unresolved readiness comment identity on demand (a lost create
 * receipt or a missing node ID) and returns the host-owned IDs. GitHub GET
 * only; used when a native handoff arrives, never on the normal watch path.
 */
export async function settleHostReadinessCommentIds(options: {
  store: OrchestrationIntakeStore;
  namespace: string;
  proposalId: string;
  repository: string;
  pullRequest: number;
  api: GithubWorkflowTransport;
  account: GithubAccountAuthentication;
  signal: AbortSignal;
}): Promise<string[]> {
  const key = prReadinessKey(
    options.namespace,
    options.proposalId,
    options.pullRequest,
  );
  const held = options.store.read(key);
  if (held.value !== null) {
    const retained = prReadinessRetainedSchema.parse(held.value);
    const settled = await settleReadinessCommentEvidence(retained.comment, {
      ...options,
      marker: prReadinessCommentMarker(
        options.namespace,
        options.proposalId,
        options.pullRequest,
      ),
    });
    if (
      settled &&
      !options.store.compareAndSwap(
        key,
        held.version,
        { ...retained, comment: settled },
        {
          kind: "native-pr-readiness-comment-reconciled",
          at: new Date().toISOString(),
        },
      )
    )
      throw new Error("Readiness record ownership changed");
    const comment = settled ?? retained.comment;
    if (comment && comment.state !== "unknown" && !comment.nodeId)
      throw new Error("Host readiness comment identity is not yet settled");
  }
  return readHostReadinessCommentIds(
    options.store,
    options.namespace,
    options.proposalId,
    options.pullRequest,
  );
}
