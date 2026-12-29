import { z } from "zod";
import { digest } from "./MultiProjectProtocol.js";
import type {
  OrchestrationIntakeStore,
  OrchestrationProposal,
} from "./OrchestrationProposal.js";
import type { WorkspaceFocus } from "./OrchestrationWorkspaceContract.js";

/**
 * A delivery is active from native admission until a durable release record
 * says its PR was merged or closed, or an operator abandoned it. Awaiting human
 * approval keeps it active. Release records are create-only and never removed.
 */
export const deliveryReleaseSchema = z.strictObject({
  schemaVersion: z.literal(1),
  proposalId: z.string().min(1).max(200),
  reason: z.enum(["pr-merged", "pr-closed", "abandoned"]),
  pullRequest: z.number().int().positive().optional(),
  actor: z.enum(["host", "operator"]),
  evidence: z.string().trim().min(1).max(2_000),
  at: z.string().min(1),
});
export type DeliveryRelease = z.infer<typeof deliveryReleaseSchema>;

export const deliveryReleaseKey = (namespace: string, proposalId: string) =>
  `native-delivery-release/${digest([namespace, proposalId])}`;

export const maxActiveDeliveries = (
  focus: Pick<WorkspaceFocus, "maxActiveDeliveries">,
) => focus.maxActiveDeliveries ?? 1;

export function readDeliveryRelease(
  store: Pick<OrchestrationIntakeStore, "read">,
  namespace: string,
  proposalId: string,
): DeliveryRelease | null {
  const { value } = store.read(deliveryReleaseKey(namespace, proposalId));
  if (value === null) return null;
  const release = deliveryReleaseSchema.parse(value);
  if (release.proposalId !== proposalId)
    throw new Error("Delivery release record does not match its proposal");
  return release;
}

/** Idempotent: an existing release is returned unchanged and never rewritten. */
export function recordDeliveryRelease(
  store: OrchestrationIntakeStore,
  namespace: string,
  release: DeliveryRelease,
): DeliveryRelease {
  const parsed = deliveryReleaseSchema.parse(release);
  const key = deliveryReleaseKey(namespace, parsed.proposalId);
  const held = store.read(key);
  if (held.value !== null)
    return readDeliveryRelease(store, namespace, parsed.proposalId)!;
  if (
    !store.compareAndSwap(key, held.version, parsed, {
      kind: `native-delivery-release-${parsed.reason}`,
      at: parsed.at,
    })
  ) {
    const existing = readDeliveryRelease(store, namespace, parsed.proposalId);
    if (existing) return existing;
    throw new Error("Delivery release changed concurrently");
  }
  return parsed;
}

/**
 * Admitted or possibly admitted: uncertain dispatch outcomes count (fail
 * closed), including in-flight proposals later superseded by re-ingestion.
 */
export const isAdmittedDelivery = (proposal: OrchestrationProposal) => {
  const status =
    proposal.status === "superseded"
      ? proposal.supersededFrom
      : proposal.status;
  return (
    status === "dispatching" ||
    status === "dispatched" ||
    (status === "unknown" &&
      Boolean(proposal.approval ?? proposal.policyDecision))
  );
};

const issueKey = ({ source }: OrchestrationProposal) =>
  JSON.stringify([source.sourceId, source.projectId, source.id]);

/**
 * One delivery per issue: its newest admitted proposal. Same-issue successors
 * stay governed by the per-issue execution hold, not by this limit.
 */
export function activeDeliveries(
  store: Pick<OrchestrationIntakeStore, "read">,
  namespace: string,
  proposals: readonly OrchestrationProposal[],
  candidate?: OrchestrationProposal,
) {
  const latest = new Map<string, OrchestrationProposal>();
  for (const proposal of proposals)
    if (isAdmittedDelivery(proposal)) latest.set(issueKey(proposal), proposal);
  return [...latest.values()]
    .filter(
      (proposal) =>
        (!candidate || issueKey(proposal) !== issueKey(candidate)) &&
        !readDeliveryRelease(store, namespace, proposal.id),
    )
    .map((proposal) => proposal.id);
}

export function deliveryCapacity(
  store: Pick<OrchestrationIntakeStore, "read">,
  namespace: string,
  focus: Pick<WorkspaceFocus, "maxActiveDeliveries">,
  proposals: readonly OrchestrationProposal[],
  candidate?: OrchestrationProposal,
) {
  const max = maxActiveDeliveries(focus);
  const active = activeDeliveries(store, namespace, proposals, candidate);
  return {
    max,
    active,
    queued: proposals
      .filter((proposal) => proposal.status === "approved")
      .map((proposal) => proposal.id),
    available: active.length < max,
  };
}

export const decisionTime = (proposal: OrchestrationProposal) =>
  proposal.approval?.at ?? proposal.policyDecision?.at ?? 0;

export type DeliveryPullRequestState = "open" | "merged" | "closed";

/**
 * Only at capacity with an approval waiting: GET-reads each active delivery's
 * PR and durably releases merged or closed ones. Unreadable or ambiguous state
 * keeps the slot held.
 */
export async function releaseTerminalDeliveries(input: {
  store: OrchestrationIntakeStore;
  namespace: string;
  focus: Pick<WorkspaceFocus, "maxActiveDeliveries">;
  proposals: readonly OrchestrationProposal[];
  pullRequest: (proposalId: string) => number | undefined;
  readState: (
    proposal: OrchestrationProposal,
    pullRequest: number,
    signal: AbortSignal,
  ) => Promise<DeliveryPullRequestState>;
  signal: AbortSignal;
  now?: () => number;
}) {
  const diagnostics: string[] = [];
  const now = input.now ?? Date.now;
  const capacity = deliveryCapacity(
    input.store,
    input.namespace,
    input.focus,
    input.proposals,
  );
  if (capacity.available || !capacity.queued.length) return diagnostics;
  for (const id of capacity.active) {
    const proposal = input.proposals.find((value) => value.id === id)!;
    const pullRequest = input.pullRequest(id);
    if (!pullRequest) continue;
    let state: DeliveryPullRequestState;
    try {
      state = await input.readState(proposal, pullRequest, input.signal);
    } catch {
      input.signal.throwIfAborted();
      diagnostics.push(
        `Delivery ${id}: PR #${pullRequest} state could not be read; delivery remains active`,
      );
      continue;
    }
    if (state === "open") continue;
    recordDeliveryRelease(input.store, input.namespace, {
      schemaVersion: 1,
      proposalId: id,
      reason: state === "merged" ? "pr-merged" : "pr-closed",
      pullRequest,
      actor: "host",
      evidence: `PR #${pullRequest} observed ${state}`,
      at: new Date(now()).toISOString(),
    });
    diagnostics.push(
      `Delivery ${id}: PR #${pullRequest} ${state}; active delivery slot released`,
    );
  }
  return diagnostics;
}
