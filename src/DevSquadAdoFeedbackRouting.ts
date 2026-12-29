import { phaseText } from "./DevSquadAdoPhaseProtocol.js";

export type DevSquadAdoRoutePhase =
  | "design"
  | "spec"
  | "plan"
  | "implement"
  | "review"
  | "finalize";

export type DevSquadAdoRouteAuthority = "phase-only";
export type DevSquadAdoFeedbackControl = "pause" | "cancel";

export type DevSquadAdoFeedbackSourceContext =
  | {
      readonly kind: "pull-request";
      readonly provider: "github" | "azure-devops";
      readonly repository: string;
      readonly pullRequestNumber: number;
      readonly sourceBranch: string;
      readonly targetBranch: string;
      readonly sessionId: string | null;
      readonly sourceId: string;
      readonly workItemId: string;
    }
  | {
      readonly kind: "work-item";
      readonly provider: "github" | "azure-devops";
      readonly organization: string;
      readonly project: string;
      readonly workItemId: string;
      readonly sourceId: string;
      readonly branch: string | null;
      readonly sessionId: string | null;
      readonly pullRequestNumber: number | null;
    };

export interface DevSquadAdoLedgerRouteState {
  readonly phase: string;
  readonly status: string;
}

export interface DevSquadAdoFeedbackRouteInput {
  readonly text: string;
  readonly context: DevSquadAdoFeedbackSourceContext;
  readonly ledger: DevSquadAdoLedgerRouteState;
  readonly replay: "fresh" | "replay";
  readonly sourceReceiptState: "completed" | "failed" | "unknown" | "uncertain";
  readonly routeAuthorization: "granted" | "denied" | "stale";
}

export interface DevSquadAdoFeedbackRouteDecision {
  readonly state: "routed" | "blocked" | "ignored" | "clarify";
  readonly reason:
    | "routed"
    | "not-a-command"
    | "ambiguous-intent"
    | "unsupported-command"
    | "authority-prohibited"
    | "transition-illegal"
    | "status-illegal"
    | "source-uncertain"
    | "route-denied"
    | "route-stale"
    | "replay";
  readonly route: {
    readonly phase: DevSquadAdoRoutePhase;
    readonly mode: "slash" | "freeform";
    readonly authority: DevSquadAdoRouteAuthority;
    readonly context: DevSquadAdoFeedbackSourceContext;
  } | null;
  readonly control?: DevSquadAdoFeedbackControl;
}

const transitionTable: Readonly<
  Record<DevSquadAdoRoutePhase, readonly DevSquadAdoRoutePhase[]>
> = {
  design: ["design", "spec", "plan"],
  spec: ["design", "spec", "plan"],
  plan: ["design", "spec", "plan", "implement"],
  implement: ["plan", "implement", "review"],
  review: ["plan", "implement", "review", "finalize"],
  finalize: ["review", "finalize"],
};

export function isFeedbackRoutePhase(
  value: string,
): value is DevSquadAdoRoutePhase {
  return Object.prototype.hasOwnProperty.call(transitionTable, value);
}

const slashVocabulary: Readonly<Record<string, DevSquadAdoRoutePhase>> = {
  "/devsquad design": "design",
  "/devsquad spec": "spec",
  "/devsquad plan": "plan",
  "/devsquad implement": "implement",
  "/devsquad review": "review",
  "/devsquad finalize": "finalize",
  "/devsquad route design": "design",
  "/devsquad route spec": "spec",
  "/devsquad route plan": "plan",
  "/devsquad route implement": "implement",
  "/devsquad route review": "review",
  "/devsquad route finalize": "finalize",
};

const freeformVocabulary: ReadonlyArray<{
  readonly phase: DevSquadAdoRoutePhase;
  readonly pattern: RegExp;
}> = [
  { phase: "finalize", pattern: /\b(finalize|finalise|wrap up)\b/i },
  { phase: "review", pattern: /\b(review|verification|verify)\b/i },
  { phase: "implement", pattern: /\b(implement|implementation|code)\b/i },
  { phase: "plan", pattern: /\b(plan|planning)\b/i },
  { phase: "spec", pattern: /\b(spec|specification)\b/i },
  { phase: "design", pattern: /\b(design)\b/i },
];

const prohibitedAuthorityPattern =
  /\b(merge|auto-merge|close (?:pr|pull request|issue|work item)|ship now)\b/i;

export function parseFeedbackPhaseCommand(
  text: string,
): DevSquadAdoRoutePhase | null {
  const command = text.trim().toLowerCase();
  if (!command.startsWith("/devsquad")) return null;
  return slashVocabulary[command] ?? null;
}

export function exactFeedbackControl(
  text: string,
): DevSquadAdoFeedbackControl | undefined {
  if (text === "/devsquad pause") return "pause";
  if (text === "/devsquad cancel") return "cancel";
}

export function feedbackControlStatusAllowed(
  control: DevSquadAdoFeedbackControl,
  status: string,
): boolean {
  return (
    status !== "cancelled" && (status !== "paused" || control === "cancel")
  );
}

function parseFreeform(text: string): DevSquadAdoRoutePhase | null {
  for (const candidate of freeformVocabulary)
    if (candidate.pattern.test(text)) return candidate.phase;
  return null;
}

function parseFreeformMatches(text: string): readonly DevSquadAdoRoutePhase[] {
  const phases = new Set<DevSquadAdoRoutePhase>();
  for (const candidate of freeformVocabulary)
    if (candidate.pattern.test(text)) phases.add(candidate.phase);
  return [...phases];
}

export function validFeedbackRouteContext(
  context: DevSquadAdoFeedbackSourceContext,
): boolean {
  if (
    context.kind === "pull-request" &&
    phaseText(context.repository, 200) &&
    Number.isSafeInteger(context.pullRequestNumber) &&
    context.pullRequestNumber > 0 &&
    phaseText(context.sourceBranch, 200) &&
    phaseText(context.targetBranch, 200) &&
    phaseText(context.sourceId, 200) &&
    phaseText(context.workItemId, 100) &&
    (context.sessionId === null || phaseText(context.sessionId, 200))
  )
    return true;
  if (
    context.kind === "work-item" &&
    phaseText(context.organization, 200) &&
    phaseText(context.project, 200) &&
    phaseText(context.workItemId, 100) &&
    phaseText(context.sourceId, 200) &&
    (context.branch === null || phaseText(context.branch, 200)) &&
    (context.sessionId === null || phaseText(context.sessionId, 200)) &&
    (context.pullRequestNumber === null ||
      (Number.isSafeInteger(context.pullRequestNumber) &&
        context.pullRequestNumber > 0))
  )
    return true;
  return false;
}

/** Deterministic host-side routing helper. Text never grants merge/close authority. */
export function routeDevSquadAdoFeedbackPhase(
  input: DevSquadAdoFeedbackRouteInput,
): DevSquadAdoFeedbackRouteDecision {
  if (
    typeof input.text !== "string" ||
    !input.text.trim() ||
    !validFeedbackRouteContext(input.context)
  )
    return { state: "blocked", reason: "unsupported-command", route: null };
  if (input.replay === "replay")
    return { state: "blocked", reason: "replay", route: null };
  if (!["completed", "failed"].includes(input.sourceReceiptState))
    return { state: "blocked", reason: "source-uncertain", route: null };
  if (input.routeAuthorization === "denied")
    return { state: "blocked", reason: "route-denied", route: null };
  if (input.routeAuthorization === "stale")
    return { state: "blocked", reason: "route-stale", route: null };
  const control = exactFeedbackControl(input.text);
  if (control !== undefined) {
    if (!feedbackControlStatusAllowed(control, input.ledger.status))
      return { state: "blocked", reason: "status-illegal", route: null };
    return { state: "routed", reason: "routed", route: null, control };
  }
  if (!isFeedbackRoutePhase(input.ledger.phase))
    return { state: "blocked", reason: "unsupported-command", route: null };
  if (input.ledger.status !== "ready")
    return { state: "blocked", reason: "status-illegal", route: null };

  const slash = parseFeedbackPhaseCommand(input.text);
  if (slash !== null) {
    if (!transitionTable[input.ledger.phase].includes(slash))
      return { state: "blocked", reason: "transition-illegal", route: null };
    return {
      state: "routed",
      reason: "routed",
      route: {
        phase: slash,
        mode: "slash",
        authority: "phase-only",
        context: input.context,
      },
    };
  }

  if (input.text.trim().startsWith("/devsquad"))
    return { state: "blocked", reason: "unsupported-command", route: null };

  if (prohibitedAuthorityPattern.test(input.text))
    return { state: "blocked", reason: "authority-prohibited", route: null };

  const freeformMatches = parseFreeformMatches(input.text);
  if (freeformMatches.length > 1)
    return { state: "clarify", reason: "ambiguous-intent", route: null };
  const freeform = parseFreeform(input.text);
  if (freeform === null)
    return { state: "ignored", reason: "not-a-command", route: null };
  if (!transitionTable[input.ledger.phase].includes(freeform))
    return { state: "blocked", reason: "transition-illegal", route: null };
  return {
    state: "routed",
    reason: "routed",
    route: {
      phase: freeform,
      mode: "freeform",
      authority: "phase-only",
      context: input.context,
    },
  };
}
