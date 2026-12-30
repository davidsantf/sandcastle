import { z } from "zod";
import { createOrchestrationProposalQueue } from "./OrchestrationProposal.js";
import {
  OrchestrationWorkspaceStore,
  readWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import {
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
} from "./OrchestrationOperations.js";
import {
  deliveryCapacity,
  isAdmittedDelivery,
  readDeliveryRelease,
  recordDeliveryRelease,
} from "./OrchestrationActiveDeliveries.js";

/**
 * Operator-recorded abandonment of an admitted delivery. It frees the active
 * delivery slot and stops further host effects for that lifecycle; it never
 * closes PRs, deletes branches or discards retained evidence.
 */
export function releaseWorkspaceDelivery(
  store: OrchestrationWorkspaceStore,
  input: unknown,
  now: () => number = Date.now,
) {
  const request = z
    .strictObject({
      proposalId: z.string().min(1).max(200),
      reason: z.string().trim().min(1).max(2_000),
    })
    .parse(input);
  const configuration = readWorkspaceConfiguration(store);
  const owner = store.read(
    `service-owner/${orchestrationServiceDigest(configuration.id)}`,
  );
  if (
    owner.value &&
    (typeof owner.value !== "object" ||
      !("state" in owner.value) ||
      owner.value.state !== "released")
  )
    throw new Error("Stop the service before releasing a delivery");
  if (readOrchestrationOperationSummary(store, configuration.id).reserved !== 0)
    throw new Error("Settle reserved operations before releasing a delivery");
  const proposals = createOrchestrationProposalQueue({
    store,
    namespace: configuration.id,
  })
    .list()
    .map((entry) => entry.proposal);
  const proposal = proposals.find((value) => value.id === request.proposalId);
  if (!proposal || !isAdmittedDelivery(proposal))
    throw new Error("Only an admitted delivery can be released");
  if (readDeliveryRelease(store, configuration.id, proposal.id))
    throw new Error("Delivery is already released");
  const release = recordDeliveryRelease(store, configuration.id, {
    schemaVersion: 1,
    proposalId: proposal.id,
    reason: "abandoned",
    actor: "operator",
    evidence: request.reason,
    at: new Date(now()).toISOString(),
  });
  const { max, active, queued } = deliveryCapacity(
    store,
    configuration.id,
    configuration.focus,
    proposals,
  );
  return { release, deliveryCapacity: { max, active, queued } };
}
