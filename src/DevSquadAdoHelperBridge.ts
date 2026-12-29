import { createHash } from "node:crypto";
import {
  runAdoFeedbackLoop,
  type AdoFeedbackLoopPullRequestContext,
  type AdoFeedbackLoopResult,
} from "./AdoFeedbackLoop.js";
import type { PublishAdoPullRequestOptions } from "./AdoPullRequestPublisher.js";
import type {
  AdoReviewFeedbackComment,
  AdoWorkItemId,
  AdoWorkItemUpdate,
} from "./AdoTeam.js";
import { boundedText } from "./DevSquadAdoCommentFeedbackProtocol.js";
import type { DevSquadAdoCommentFeedbackEvidence } from "./DevSquadAdoCommentFeedbackTypes.js";
import { phaseText } from "./DevSquadAdoPhaseProtocol.js";

/**
 * Read-only bridge between the existing ADO helpers and the DevSquad phase path.
 * Nothing here publishes, writes work items, grants authority, or selects a phase.
 */

export interface ObserveAdoFeedbackForDevSquadOptions {
  /** Only `getPullRequestCiStatus` and `getPullRequestReviewFeedback` are used. */
  readonly controlPlane: object;
  readonly workItemId: AdoWorkItemId;
  readonly pullRequest: AdoFeedbackLoopPullRequestContext;
  readonly maxObservations?: number;
  readonly maxUnchangedObservations?: number;
}

const READ_METHODS = [
  "getPullRequestCiStatus",
  "getPullRequestReviewFeedback",
] as const;

const WRITE_OPTIONS = [
  "recordProgressComment",
  "recordActionableFeedbackComment",
  "recordCompletionSummaryComment",
  "progressWorkItemUpdate",
  "completionWorkItemUpdate",
] as const;

/**
 * Runs the existing `runAdoFeedbackLoop` with every work-item write disabled.
 * The loop only receives a facade exposing the two read methods, so a write is
 * impossible even if the supplied control plane has write capability.
 */
export const observeAdoFeedbackForDevSquad = async (
  options: ObserveAdoFeedbackForDevSquadOptions,
): Promise<AdoFeedbackLoopResult> => {
  if (typeof options !== "object" || options === null)
    throw new Error("DevSquad ADO feedback observation requires options");
  for (const key of WRITE_OPTIONS) {
    if (key in options)
      throw new Error(
        `DevSquad ADO feedback observation is read-only; option '${key}' is not allowed`,
      );
  }
  const source = options.controlPlane as Record<string, unknown> | null;
  const readOnly: Record<string, unknown> = {};
  for (const method of READ_METHODS) {
    const fn =
      typeof source === "object" && source ? source[method] : undefined;
    if (typeof fn !== "function")
      throw new Error(
        `DevSquad ADO feedback observation requires control-plane method '${method}'`,
      );
    readOnly[method] = (pullRequestId: string) =>
      (fn as (id: string) => unknown).call(source, pullRequestId);
  }
  return runAdoFeedbackLoop({
    controlPlane: Object.freeze(readOnly),
    workItemId: options.workItemId,
    pullRequest: options.pullRequest,
    maxObservations: options.maxObservations,
    maxUnchangedObservations: options.maxUnchangedObservations,
  });
};

export interface DevSquadAdoFeedbackEvidenceProvenance {
  /** Host provider label, e.g. "ado". */
  readonly provider: string;
  /** Canonical UTC ISO timestamp of the host observation. */
  readonly observedAt: string;
  /**
   * Authoritative host order for the first mapped comment. Later comments use
   * consecutive ordinals in the order the provider returned them.
   */
  readonly firstOrdinal: number;
  /** Host-retained immutable evidence id for one mapped comment. */
  readonly immutableEvidenceId: (comment: {
    readonly pullRequestId: string;
    readonly commentId: string;
    readonly eventVersion: string;
  }) => string;
}

const MAX_EVIDENCE = 64;
const MAX_BODY_BYTES = 4096;
const MAX_TOTAL_BODY_BYTES = 131072;

const digest = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("base64url");

const commentVersion = (comment: AdoReviewFeedbackComment): string =>
  digest(
    JSON.stringify([
      "ado-review-comment.v1",
      comment.id,
      comment.author ?? null,
      comment.body,
      comment.filePath ?? null,
      comment.line ?? null,
    ]),
  );

/**
 * Maps actionable review comments from the last feedback-loop observation into
 * untrusted `runDevSquadAdoCommentFeedback` evidence. CI-only actions and
 * non-actionable results map to no evidence. Throws instead of inventing
 * identities when a comment has no stable id or exceeds evidence bounds.
 */
export const mapAdoFeedbackLoopToDevSquadEvidence = (
  result: AdoFeedbackLoopResult,
  pullRequestId: string,
  provenance: DevSquadAdoFeedbackEvidenceProvenance,
): readonly DevSquadAdoCommentFeedbackEvidence[] => {
  if (!phaseText(pullRequestId))
    throw new Error(
      "DevSquad ADO feedback evidence requires a pull request id",
    );
  if (!phaseText(provenance.provider))
    throw new Error("DevSquad ADO feedback evidence requires a provider");
  if (
    !Number.isSafeInteger(provenance.firstOrdinal) ||
    provenance.firstOrdinal < 0
  )
    throw new Error(
      "DevSquad ADO feedback evidence requires a non-negative integer firstOrdinal",
    );
  const observedAt = new Date(provenance.observedAt);
  if (
    Number.isNaN(observedAt.getTime()) ||
    observedAt.toISOString() !== provenance.observedAt
  )
    throw new Error(
      "DevSquad ADO feedback evidence requires a canonical UTC observedAt",
    );

  const last = result.observations.at(-1);
  const comments =
    last?.actions.flatMap((action) =>
      action.kind === "local-update" ? action.comments : [],
    ) ?? [];
  if (comments.length > MAX_EVIDENCE)
    throw new Error(
      `DevSquad ADO feedback evidence is limited to ${MAX_EVIDENCE} comments`,
    );
  if (
    comments.length > 0 &&
    provenance.firstOrdinal > Number.MAX_SAFE_INTEGER - (comments.length - 1)
  )
    throw new Error(
      "DevSquad ADO feedback evidence ordinals exceed safe range",
    );

  const seen = new Set<string>();
  const seenImmutable = new Set<string>();
  let totalBytes = 0;
  return comments.map((comment, index) => {
    if (!phaseText(comment.id))
      throw new Error(
        "DevSquad ADO feedback evidence requires a stable review comment id",
      );
    if (seen.has(comment.id))
      throw new Error(
        `DevSquad ADO feedback evidence has duplicate comment id '${comment.id}'`,
      );
    seen.add(comment.id);
    // Same body rules as comment-feedback validation; never rewrite evidence.
    if (!boundedText(comment.body, MAX_BODY_BYTES))
      throw new Error(
        `DevSquad ADO feedback evidence body for comment '${comment.id}' must be 1..${MAX_BODY_BYTES} bytes of NFC text without NUL`,
      );
    totalBytes += Buffer.byteLength(comment.body);
    if (totalBytes > MAX_TOTAL_BODY_BYTES)
      throw new Error(
        `DevSquad ADO feedback evidence bodies exceed ${MAX_TOTAL_BODY_BYTES} bytes in total`,
      );
    const eventVersion = commentVersion(comment);
    const immutableEvidenceId = provenance.immutableEvidenceId({
      pullRequestId,
      commentId: comment.id,
      eventVersion,
    });
    if (
      !phaseText(immutableEvidenceId) ||
      seenImmutable.has(immutableEvidenceId)
    )
      throw new Error(
        "DevSquad ADO feedback evidence requires a bounded, unique immutable evidence id",
      );
    seenImmutable.add(immutableEvidenceId);
    return {
      kind: "review-feedback",
      provider: provenance.provider,
      containerId: pullRequestId,
      eventId: comment.id,
      eventVersion,
      ordinal: provenance.firstOrdinal + index,
      observedAt: provenance.observedAt,
      immutableEvidenceId,
      body: comment.body,
    };
  });
};

export interface PreparedAdoPullRequestPublication {
  /** Canonical JSON suitable as a host-selected `prepare` phase `content`. */
  readonly content: string;
  /** SHA-256 of `content`, canonical B32 (base64url, 43 characters). */
  readonly digest: string;
}

const PUBLICATION_KEYS = [
  "title",
  "description",
  "sourceBranch",
  "targetBranch",
  "workItemIds",
  "draft",
  "workItemComments",
  "workItemUpdates",
] as const;
const UPDATE_KEYS = [
  "title",
  "description",
  "state",
  "assignedTo",
  "tags",
] as const;
const MAX_PUBLICATION_CHARS = 65536;
const MAX_PUBLICATION_ITEMS = 64;

const fail = (detail: string): never => {
  throw new Error(`Invalid ADO pull request publication: ${detail}`);
};

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

const onlyKeys = (
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
) => {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(`unknown ${where} field '${key}'`);
};

const requiredText = (value: unknown, where: string): string =>
  typeof value === "string" && value.trim().length > 0
    ? value
    : fail(`${where} must be a non-empty string`);

const optionalText = (value: unknown, where: string): string | undefined =>
  value === undefined
    ? undefined
    : typeof value === "string"
      ? value
      : fail(`${where} must be a string`);

const workItemId = (value: unknown, where: string): AdoWorkItemId =>
  (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
  (typeof value === "string" && value.trim().length > 0)
    ? (value as AdoWorkItemId)
    : fail(`${where} must be a work item id`);

const boundedArray = (value: unknown, where: string): readonly unknown[] => {
  if (!Array.isArray(value)) return fail(`${where} must be an array`);
  if (value.length > MAX_PUBLICATION_ITEMS)
    fail(`${where} exceeds ${MAX_PUBLICATION_ITEMS} items`);
  return value;
};

const workItemUpdate = (value: unknown, where: string): AdoWorkItemUpdate => {
  if (!isPlain(value)) return fail(`${where} must be an object`);
  onlyKeys(value, UPDATE_KEYS, where);
  const assignedTo = value.assignedTo;
  if (
    assignedTo !== undefined &&
    assignedTo !== null &&
    typeof assignedTo !== "string"
  )
    fail(`${where}.assignedTo must be a string or null`);
  return {
    title: optionalText(value.title, `${where}.title`),
    description: optionalText(value.description, `${where}.description`),
    state: optionalText(value.state, `${where}.state`),
    assignedTo: assignedTo as string | null | undefined,
    tags:
      value.tags === undefined
        ? undefined
        : boundedArray(value.tags, `${where}.tags`).map((tag, i) =>
            requiredText(tag, `${where}.tags[${i}]`),
          ),
  };
};

/** Recursively sorts keys and drops `undefined` for deterministic content. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    isPlain(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .filter((k) => v[k] !== undefined)
            .map((k) => [k, v[k]]),
        )
      : v,
  );

const normalizePublication = (value: unknown): PublishAdoPullRequestOptions => {
  if (!isPlain(value)) return fail("options must be a plain object");
  onlyKeys(value, PUBLICATION_KEYS, "options");
  if (value.draft !== undefined && typeof value.draft !== "boolean")
    fail("draft must be a boolean");
  return {
    title: requiredText(value.title, "title"),
    description: optionalText(value.description, "description"),
    sourceBranch: requiredText(value.sourceBranch, "sourceBranch"),
    targetBranch: requiredText(value.targetBranch, "targetBranch"),
    workItemIds:
      value.workItemIds === undefined
        ? undefined
        : boundedArray(value.workItemIds, "workItemIds").map((id, i) =>
            workItemId(id, `workItemIds[${i}]`),
          ),
    draft: value.draft as boolean | undefined,
    workItemComments:
      value.workItemComments === undefined
        ? undefined
        : boundedArray(value.workItemComments, "workItemComments").map(
            (item, i) => {
              const where = `workItemComments[${i}]`;
              if (!isPlain(item)) return fail(`${where} must be an object`);
              onlyKeys(item, ["workItemId", "body"], where);
              return {
                workItemId: workItemId(item.workItemId, `${where}.workItemId`),
                body: requiredText(item.body, `${where}.body`),
              };
            },
          ),
    workItemUpdates:
      value.workItemUpdates === undefined
        ? undefined
        : boundedArray(value.workItemUpdates, "workItemUpdates").map(
            (item, i) => {
              const where = `workItemUpdates[${i}]`;
              if (!isPlain(item)) return fail(`${where} must be an object`);
              onlyKeys(item, ["workItemId", "update"], where);
              return {
                workItemId: workItemId(item.workItemId, `${where}.workItemId`),
                update: workItemUpdate(item.update, `${where}.update`),
              };
            },
          ),
  };
};

/**
 * Content-only preparation of `publishAdoPullRequest` options for a
 * host-selected DevSquad `prepare` phase. It validates against the existing
 * publisher contract and returns canonical content plus its digest. It never
 * creates a pull request; publication stays a separate host decision.
 */
export const prepareAdoPullRequestPublication = (
  options: PublishAdoPullRequestOptions,
): PreparedAdoPullRequestPublication => {
  const content = canonicalJson(normalizePublication(options));
  if (content.length > MAX_PUBLICATION_CHARS)
    fail(`content exceeds ${MAX_PUBLICATION_CHARS} characters`);
  return { content, digest: digest(content) };
};

/**
 * Rehydrates prepared content for the host. Throws unless the content is the
 * exact canonical form and, when given, matches the expected digest.
 */
export const parseAdoPullRequestPublication = (
  content: string,
  expectedDigest?: string,
): PublishAdoPullRequestOptions => {
  if (typeof content !== "string" || content.length > MAX_PUBLICATION_CHARS)
    fail("content must be a bounded string");
  if (expectedDigest !== undefined && digest(content) !== expectedDigest)
    fail("content digest mismatch");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return fail("content is not JSON");
  }
  const normalized = normalizePublication(parsed);
  if (canonicalJson(normalized) !== content) fail("content is not canonical");
  return normalized;
};
