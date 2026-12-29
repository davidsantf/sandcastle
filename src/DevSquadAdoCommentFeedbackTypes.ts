import type {
  DevSquadAdoClaimAuthorityInput,
  DevSquadAdoWorkItemId,
  DevSquadAdoWorkflowState,
} from "./DevSquadAdoWorkflowLedger.js";
import type {
  DevSquadAdoPhaseDependencies,
  DevSquadAdoPhaseInput,
  DevSquadAdoPhaseRecoveryDependencies,
  DevSquadAdoPhaseResult,
  DevSquadAdoPhaseTerminalReceiptVerifier,
} from "./DevSquadAdoPhaseTypes.js";
import type { DevSquadReworkReferences } from "./DevSquadSandcastleExecutionAdapter.js";
import type {
  DevSquadAdoFeedbackControl,
  DevSquadAdoFeedbackRouteDecision,
  DevSquadAdoFeedbackRouteInput,
  DevSquadAdoFeedbackSourceContext,
} from "./DevSquadAdoFeedbackRouting.js";
import type {
  DevSquadAdoHumanControlDependencies,
  DevSquadAdoHumanControlResult,
  DevSquadAdoHumanDecision,
} from "./DevSquadAdoHumanControlTypes.js";
import type { DevSquadAdoDesignTarget } from "./DevSquadAdoDesignApprovalTarget.js";

export interface DevSquadAdoCommentFeedbackEvidence {
  readonly kind: "comment" | "review-feedback";
  readonly provider: string;
  readonly containerId: string;
  readonly eventId: string;
  readonly eventVersion: string;
  /** Authoritative host-observed order, not identifier spelling. */
  readonly ordinal: number;
  readonly observedAt: string;
  readonly immutableEvidenceId: string;
  /** Untrusted content for normalization, never authorization. */
  readonly body: string;
}

export interface DevSquadAdoCommentFeedbackSource {
  readonly input: DevSquadAdoPhaseInput;
  readonly receipt: {
    readonly state: "completed" | "failed";
    readonly intent: string;
    readonly reservationRevision: number;
    readonly terminalRevision: number;
    readonly receiptDigest: string;
  };
}

export type DevSquadAdoCommentFeedbackSelectionPhase =
  | { readonly kind: "feedback-prepare" }
  | {
      readonly kind: "phase-reentry";
      readonly phase: DevSquadAdoPhaseInput["phase"];
    }
  | {
      readonly kind: "continue-rework";
      readonly phase: Extract<
        DevSquadAdoPhaseInput["phase"],
        { kind: "implement" }
      >;
    };

export interface DevSquadAdoCommentFeedbackSelection {
  readonly occurrence: string;
  readonly plugin: { readonly id: string; readonly version: string };
  readonly expected: DevSquadAdoWorkflowState & { readonly revision: number };
  readonly success: DevSquadAdoWorkflowState;
  readonly failure: DevSquadAdoWorkflowState;
  readonly phase: DevSquadAdoCommentFeedbackSelectionPhase;
  readonly authority: DevSquadAdoClaimAuthorityInput;
  readonly timeoutMs?: number;
}

export interface RunDevSquadAdoCommentFeedbackRequest {
  readonly workItemId: DevSquadAdoWorkItemId;
  readonly source: DevSquadAdoCommentFeedbackSource;
  readonly evidence: readonly DevSquadAdoCommentFeedbackEvidence[];
  readonly selection: DevSquadAdoCommentFeedbackSelection;
  /** 1..300000 milliseconds; default 30000. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface DevSquadAdoCommentFeedbackNormalizationRequest {
  readonly workItemId: string;
  readonly source: DevSquadAdoCommentFeedbackSource;
  readonly evidence: readonly DevSquadAdoCommentFeedbackEvidence[];
  readonly evidenceDigest: string;
  readonly selection: Omit<
    DevSquadAdoCommentFeedbackSelection,
    "authority" | "timeoutMs"
  >;
}

export interface DevSquadAdoCommentFeedbackRouteAuthorizationRequest {
  readonly workItemId: string;
  readonly source: DevSquadAdoCommentFeedbackSource;
  readonly evidenceDigest: string;
  readonly normalizerId: string;
  readonly normalizedEvidenceId: string;
  readonly normalizedDigest: string;
  readonly normalizedContent: string;
  readonly selectedPhase: DevSquadAdoPhaseInput;
  readonly reworkSource?: {
    readonly context: DevSquadAdoFeedbackSourceContext;
    readonly immutableEvidenceId: string;
  };
  readonly challenge: string;
  /** Nonsecret identity only. The capability goes only to slice 16. */
  readonly ownerId: string;
  readonly fencingValue: number;
}

export interface DevSquadAdoCommentFeedbackBinding {
  readonly sourceIntent: string;
  readonly sourceTerminalRevision: number;
  readonly sourceReceiptDigest: string;
  readonly evidenceDigest: string;
  readonly normalizedDigest: string;
  readonly selectedOccurrence: string;
}

export interface DevSquadAdoFeedbackControlEvidenceRequest {
  readonly workItemId: string;
  readonly action: DevSquadAdoFeedbackControl;
  readonly comment: DevSquadAdoCommentFeedbackEvidence;
  readonly source: DevSquadAdoCommentFeedbackSource;
}

export interface DevSquadAdoFeedbackReworkSourceRequest {
  readonly workItemId: string;
  readonly expected: DevSquadAdoCommentFeedbackSelection["expected"];
  readonly references: DevSquadReworkReferences;
  readonly target: DevSquadAdoDesignTarget;
  readonly targetBranch: string;
  readonly evidence: readonly DevSquadAdoCommentFeedbackEvidence[];
  readonly evidenceDigest: string;
  readonly challenge: string;
}

export interface DevSquadAdoCommentFeedbackDependencies {
  readonly normalizeFeedback: (
    request: DevSquadAdoCommentFeedbackNormalizationRequest,
    signal: AbortSignal,
  ) => Promise<
    | {
        readonly kind: "normalized";
        readonly request: DevSquadAdoCommentFeedbackNormalizationRequest;
        readonly content: string;
        readonly normalizerId: string;
        readonly immutableEvidenceId: string;
      }
    | { readonly kind: "rejected" }
  >;
  readonly authorizeRoute: (
    request: DevSquadAdoCommentFeedbackRouteAuthorizationRequest,
    signal: AbortSignal,
  ) => Promise<
    | {
        readonly kind: "granted";
        readonly request: DevSquadAdoCommentFeedbackRouteAuthorizationRequest;
        readonly expiresAt: string;
      }
    | { readonly kind: "denied" }
  >;
  /**
   * Optional host override for route selection. When omitted, core uses the
   * deterministic default route selector.
   */
  readonly selectRoute?: (
    request: DevSquadAdoFeedbackRouteInput,
    signal: AbortSignal,
  ) => Promise<DevSquadAdoFeedbackRouteDecision>;
  /** Verify every evidence item's association with this work item and retained PR. */
  readonly verifyReworkSource?: (
    request: DevSquadAdoFeedbackReworkSourceRequest,
    signal: AbortSignal,
  ) => Promise<
    | {
        readonly kind: "verified";
        readonly request: DevSquadAdoFeedbackReworkSourceRequest;
        readonly context: DevSquadAdoFeedbackSourceContext;
        readonly immutableEvidenceId: string;
      }
    | { readonly kind: "denied" }
  >;
  readonly controls?: Pick<
    DevSquadAdoHumanControlDependencies,
    "verifyHumanDecision" | "authorizeControl" | "verifyRetainedControl"
  > & {
    /** Verify immutable authorship and work-item/target association for the exact event. */
    readonly resolveDecision: (
      request: DevSquadAdoFeedbackControlEvidenceRequest,
      signal: AbortSignal,
    ) => Promise<
      | {
          readonly kind: "verified";
          readonly request: DevSquadAdoFeedbackControlEvidenceRequest;
          readonly decision: DevSquadAdoHumanDecision;
        }
      | { readonly kind: "denied" }
    >;
  };
  /** Phase work still delegates through slice 16. */
  readonly phase: DevSquadAdoPhaseDependencies;
  readonly utcNow?: () => number;
  readonly monotonicNow?: () => number;
}

export interface DevSquadAdoCommentFeedbackRecoveryRequest {
  readonly workItemId: DevSquadAdoWorkItemId;
  readonly source: DevSquadAdoCommentFeedbackSource;
  /** Exact host-retained selected input returned to slice 16 originally. */
  readonly selectedPhase: DevSquadAdoPhaseInput;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface DevSquadAdoCommentFeedbackRecoveryDependencies {
  readonly phase: DevSquadAdoPhaseRecoveryDependencies;
  readonly verifySourceReceipt?: DevSquadAdoPhaseTerminalReceiptVerifier;
  readonly utcNow?: () => number;
  readonly monotonicNow?: () => number;
}

export interface DevSquadAdoCommentFeedbackResult {
  readonly state: "blocked" | "delegated" | "control";
  readonly reason:
    | "delegated"
    | "invalid-input"
    | "input-limit"
    | "source-unverified"
    | "normalization-rejected"
    | "clarification-required"
    | "rework-context-unverified"
    | "route-denied"
    | "control-delegated"
    | "dependency-failed"
    | "deadline"
    | "cancelled"
    | "call-limit";
  readonly binding: DevSquadAdoCommentFeedbackBinding | null;
  readonly phase: DevSquadAdoPhaseResult | null;
  readonly control?: DevSquadAdoHumanControlResult;
}
