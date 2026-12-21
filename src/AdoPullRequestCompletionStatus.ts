import type {
  DevSquadAdoPullRequestApprovalState,
  DevSquadAdoPullRequestCompletionStatus,
  DevSquadAdoPullRequestMergeState,
} from "./DevSquadAdoHumanFinalization.js";

/** Reviewer subset of an Azure DevOps `GitPullRequest` payload. */
export interface AdoPullRequestStatusReviewer {
  /** 10 approved, 5 approved with suggestions, 0 no vote, -5 waiting for author, -10 rejected. */
  readonly vote: number;
  readonly isRequired?: boolean;
}

/** Status subset of an Azure DevOps `GitPullRequest` payload. */
export interface AdoPullRequestStatusPayload {
  /** `active`, `completed`, or `abandoned`; any other value fails closed. */
  readonly status: string;
  readonly reviewers?: readonly AdoPullRequestStatusReviewer[];
}

const MERGE_STATES: Readonly<Record<string, DevSquadAdoPullRequestMergeState>> =
  { active: "active", completed: "completed", abandoned: "abandoned" };
const VOTES: readonly number[] = [10, 5, 0, -5, -10];
const MAX_REVIEWERS = 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const own = (value: Record<string, unknown>, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor)) throw new Error("invalid-response");
  return descriptor.value;
};

/**
 * Maps an Azure DevOps PR status payload onto the finalization observation.
 * Throws on any unknown status, vote, or shape so callers fail closed.
 *
 * Approval reflects reviewer votes only, not branch-policy evaluation: any
 * rejection is `rejected`; waiting-for-author or an unapproved required
 * reviewer is `pending`; otherwise at least one approving vote is `approved`.
 */
export const mapAdoPullRequestCompletionStatus = (
  payload: unknown,
): DevSquadAdoPullRequestCompletionStatus => {
  if (!isRecord(payload)) throw new Error("invalid-response");
  const status = own(payload, "status");
  const mergeState =
    typeof status === "string" &&
    Object.hasOwn(MERGE_STATES, status.toLowerCase())
      ? MERGE_STATES[status.toLowerCase()]
      : undefined;
  if (mergeState === undefined) throw new Error("invalid-response");

  const rawReviewers = own(payload, "reviewers");
  if (
    rawReviewers !== undefined &&
    (!Array.isArray(rawReviewers) || rawReviewers.length > MAX_REVIEWERS)
  )
    throw new Error("invalid-response");
  const reviewers = Array.from(
    (rawReviewers ?? []) as unknown[],
    (reviewer) => {
      if (!isRecord(reviewer)) throw new Error("invalid-response");
      const vote = own(reviewer, "vote");
      const isRequired = own(reviewer, "isRequired");
      if (
        typeof vote !== "number" ||
        !VOTES.includes(vote) ||
        (isRequired !== undefined && typeof isRequired !== "boolean")
      )
        throw new Error("invalid-response");
      return { vote, isRequired: isRequired === true };
    },
  );

  let approval: DevSquadAdoPullRequestApprovalState;
  if (reviewers.some((reviewer) => reviewer.vote === -10))
    approval = "rejected";
  else if (
    reviewers.some(
      (reviewer) =>
        reviewer.vote === -5 || (reviewer.isRequired && reviewer.vote < 5),
    )
  )
    approval = "pending";
  else
    approval = reviewers.some((reviewer) => reviewer.vote >= 5)
      ? "approved"
      : "pending";
  return { mergeState, approval };
};
