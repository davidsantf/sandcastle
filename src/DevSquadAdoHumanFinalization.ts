import type {
  AdoControlPlane,
  AdoWorkItemContext,
  AdoWorkItemId,
  AdoWorkItemUpdate,
} from "./AdoTeam.js";

export type DevSquadAdoPullRequestMergeState =
  | "active"
  | "completed"
  | "abandoned";

export type DevSquadAdoPullRequestApprovalState =
  | "approved"
  | "pending"
  | "rejected";

/** Minimized PR completion observation returned by the injected host seam. */
export interface DevSquadAdoPullRequestCompletionStatus {
  readonly mergeState: DevSquadAdoPullRequestMergeState;
  readonly approval: DevSquadAdoPullRequestApprovalState;
}

/**
 * Host-verified human finalization decision. Core never derives it from
 * comments, labels, reactions, or actor names.
 */
export type DevSquadAdoHumanFinalizationDecision =
  | { readonly status: "confirmed" }
  | { readonly status: "pending" }
  | { readonly status: "rejected" };

export interface DevSquadAdoHumanFinalizationPolicy {
  /** When false, the configured policy alone permits completion. */
  readonly requireHumanConfirmation: boolean;
  readonly requireApproval: boolean;
}

export interface DevSquadAdoHumanFinalizationControlPlane {
  readonly getPullRequestCompletionStatus: (
    pullRequestId: string,
  ) => Promise<DevSquadAdoPullRequestCompletionStatus>;
  readonly updateWorkItem: AdoControlPlane["updateWorkItem"];
}

export interface DevSquadAdoHumanDecisionRequest {
  readonly workItemId: AdoWorkItemId;
  readonly pullRequestId: string;
}

export interface DevSquadAdoHumanFinalizationDependencies {
  readonly controlPlane: DevSquadAdoHumanFinalizationControlPlane;
  readonly getHumanDecision?: (
    request: DevSquadAdoHumanDecisionRequest,
  ) => Promise<DevSquadAdoHumanFinalizationDecision>;
}

export interface FinalizeDevSquadAdoWorkItemRequest {
  readonly workItemId: AdoWorkItemId;
  readonly pullRequestId: string;
  readonly policy: DevSquadAdoHumanFinalizationPolicy;
  readonly completionWorkItemUpdate: AdoWorkItemUpdate;
}

export type DevSquadAdoHumanFinalizationReason =
  | "work-item-updated"
  | "pull-request-not-completed"
  | "approval-pending"
  | "human-confirmation-pending"
  | "work-item-update-uncertain"
  | "pull-request-abandoned"
  | "approval-rejected"
  | "human-rejected"
  | "invalid-request"
  | "observation-unavailable";

export type DevSquadAdoHumanFinalizationResult =
  | {
      readonly kind: "completed";
      readonly reason: "work-item-updated";
      readonly summary: string;
      readonly pullRequest: DevSquadAdoPullRequestCompletionStatus;
      readonly workItem: AdoWorkItemContext;
    }
  | {
      readonly kind: "pending";
      readonly reason:
        | "pull-request-not-completed"
        | "approval-pending"
        | "human-confirmation-pending"
        | "work-item-update-uncertain";
      readonly summary: string;
      readonly pendingHumanAction: string;
      readonly pullRequest: DevSquadAdoPullRequestCompletionStatus;
    }
  | {
      readonly kind: "blocked";
      readonly reason:
        | "pull-request-abandoned"
        | "approval-rejected"
        | "human-rejected"
        | "invalid-request"
        | "observation-unavailable";
      readonly summary: string;
      readonly pullRequest?: DevSquadAdoPullRequestCompletionStatus;
    };

const MAX_ID_LENGTH = 256;
const MERGE_STATES: readonly string[] = ["active", "completed", "abandoned"];
const APPROVAL_STATES: readonly string[] = ["approved", "pending", "rejected"];
const DECISIONS: readonly string[] = ["confirmed", "pending", "rejected"];
const UPDATE_KEYS: readonly string[] = [
  "title",
  "description",
  "state",
  "assignedTo",
  "tags",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readOwn = (value: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;

const isValidId = (value: unknown): boolean =>
  (typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH) ||
  (typeof value === "number" && Number.isSafeInteger(value) && value > 0);

const isValidUpdate = (value: unknown): value is AdoWorkItemUpdate => {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => UPDATE_KEYS.includes(key));
};

const blocked = (
  reason: Extract<
    DevSquadAdoHumanFinalizationResult,
    { kind: "blocked" }
  >["reason"],
  summary: string,
  pullRequest?: DevSquadAdoPullRequestCompletionStatus,
): DevSquadAdoHumanFinalizationResult =>
  pullRequest === undefined
    ? { kind: "blocked", reason, summary }
    : { kind: "blocked", reason, summary, pullRequest };

const pending = (
  reason: Extract<
    DevSquadAdoHumanFinalizationResult,
    { kind: "pending" }
  >["reason"],
  summary: string,
  pendingHumanAction: string,
  pullRequest: DevSquadAdoPullRequestCompletionStatus,
): DevSquadAdoHumanFinalizationResult => ({
  kind: "pending",
  reason,
  summary,
  pendingHumanAction,
  pullRequest,
});

const projectCompletionStatus = (
  value: unknown,
): DevSquadAdoPullRequestCompletionStatus | undefined => {
  if (!isRecord(value)) return undefined;
  const mergeState = readOwn(value, "mergeState");
  const approval = readOwn(value, "approval");
  if (
    typeof mergeState !== "string" ||
    !MERGE_STATES.includes(mergeState) ||
    typeof approval !== "string" ||
    !APPROVAL_STATES.includes(approval)
  ) {
    return undefined;
  }
  return {
    mergeState: mergeState as DevSquadAdoPullRequestMergeState,
    approval: approval as DevSquadAdoPullRequestApprovalState,
  };
};

const projectDecision = (
  value: unknown,
): DevSquadAdoHumanFinalizationDecision["status"] | undefined => {
  if (!isRecord(value)) return undefined;
  const status = readOwn(value, "status");
  return typeof status === "string" && DECISIONS.includes(status)
    ? (status as DevSquadAdoHumanFinalizationDecision["status"])
    : undefined;
};

/**
 * Completes a DevSquad/ADO work item only after the injected control plane
 * reports the PR as completed, required approval is observed, and either the
 * host-verified human decision or the configured policy permits finalization.
 *
 * Never merges, approves, or completes a PR; the only effect is one
 * host-supplied work-item update through the injected seam.
 */
export const finalizeDevSquadAdoWorkItem = async (
  request: FinalizeDevSquadAdoWorkItemRequest,
  dependencies: DevSquadAdoHumanFinalizationDependencies,
): Promise<DevSquadAdoHumanFinalizationResult> => {
  if (!isRecord(request) || !isRecord(dependencies)) {
    return blocked("invalid-request", "Finalization request is malformed.");
  }
  const { workItemId, pullRequestId, policy, completionWorkItemUpdate } =
    request;
  const controlPlane = dependencies.controlPlane;
  const getHumanDecision = dependencies.getHumanDecision;

  if (
    !isValidId(workItemId) ||
    typeof pullRequestId !== "string" ||
    !isValidId(pullRequestId) ||
    !isRecord(policy) ||
    typeof policy.requireHumanConfirmation !== "boolean" ||
    typeof policy.requireApproval !== "boolean" ||
    !isValidUpdate(completionWorkItemUpdate) ||
    !isRecord(controlPlane) ||
    typeof controlPlane.getPullRequestCompletionStatus !== "function" ||
    typeof controlPlane.updateWorkItem !== "function" ||
    (policy.requireHumanConfirmation && typeof getHumanDecision !== "function")
  ) {
    return blocked(
      "invalid-request",
      "Finalization request, policy, work-item update, or injected dependencies are invalid.",
    );
  }

  const requireHumanConfirmation = policy.requireHumanConfirmation;
  const requireApproval = policy.requireApproval;
  const update: AdoWorkItemUpdate = { ...completionWorkItemUpdate };

  let pullRequest: DevSquadAdoPullRequestCompletionStatus | undefined;
  try {
    pullRequest = projectCompletionStatus(
      await controlPlane.getPullRequestCompletionStatus(pullRequestId),
    );
  } catch {
    pullRequest = undefined;
  }
  if (pullRequest === undefined) {
    return blocked(
      "observation-unavailable",
      `Pull request ${pullRequestId} completion status could not be observed; the work item was not updated.`,
    );
  }

  if (pullRequest.mergeState === "abandoned") {
    return blocked(
      "pull-request-abandoned",
      `Pull request ${pullRequestId} was abandoned; the work item was not updated.`,
      pullRequest,
    );
  }
  if (requireApproval && pullRequest.approval === "rejected") {
    return blocked(
      "approval-rejected",
      `Pull request ${pullRequestId} approval was rejected; the work item was not updated.`,
      pullRequest,
    );
  }
  if (pullRequest.mergeState === "active") {
    return pending(
      "pull-request-not-completed",
      `Pull request ${pullRequestId} is not completed; the work item was not updated.`,
      `Await completion of pull request ${pullRequestId} through the provider's own review policy.`,
      pullRequest,
    );
  }
  if (requireApproval && pullRequest.approval === "pending") {
    return pending(
      "approval-pending",
      `Pull request ${pullRequestId} is completed but required approval is not observed; the work item was not updated.`,
      `Await the required approval observation for pull request ${pullRequestId}.`,
      pullRequest,
    );
  }

  if (requireHumanConfirmation) {
    let decision: DevSquadAdoHumanFinalizationDecision["status"] | undefined;
    try {
      decision = projectDecision(
        await getHumanDecision!({ workItemId, pullRequestId }),
      );
    } catch {
      decision = undefined;
    }
    if (decision === undefined) {
      return blocked(
        "observation-unavailable",
        `Human finalization decision for work item ${String(workItemId)} could not be verified; the work item was not updated.`,
        pullRequest,
      );
    }
    if (decision === "rejected") {
      return blocked(
        "human-rejected",
        `Human finalization of work item ${String(workItemId)} was rejected; the work item was not updated.`,
        pullRequest,
      );
    }
    if (decision === "pending") {
      return pending(
        "human-confirmation-pending",
        `Pull request ${pullRequestId} satisfies completion criteria; work item ${String(workItemId)} awaits human finalization confirmation.`,
        `Confirm or reject finalization of work item ${String(workItemId)} through the host's verified decision channel.`,
        pullRequest,
      );
    }
  }

  let workItem: AdoWorkItemContext;
  try {
    workItem = await controlPlane.updateWorkItem(workItemId, update);
  } catch {
    return pending(
      "work-item-update-uncertain",
      `The completion update for work item ${String(workItemId)} has an uncertain outcome.`,
      `Inspect work item ${String(workItemId)} before any retry; do not repeat the update blindly.`,
      pullRequest,
    );
  }

  return {
    kind: "completed",
    reason: "work-item-updated",
    summary: `Pull request ${pullRequestId} completion criteria were satisfied and work item ${String(workItemId)} was updated.`,
    pullRequest,
    workItem,
  };
};
