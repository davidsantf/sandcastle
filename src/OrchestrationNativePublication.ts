import type { MultiProjectHost } from "./MultiProjectOrchestrator.js";
import type { CoworkOrchestrationFactoryOptions } from "./MultiProjectCoworkFactory.js";
import type { OrchestrationProposal } from "./OrchestrationProposal.js";
import { digest, type OrchestrationTask } from "./MultiProjectProtocol.js";
import type {
  WorkspaceConfiguration,
  WorkspaceDiscoverySource,
} from "./OrchestrationWorkspaceContract.js";
import { evaluateOrchestrationFocus } from "./OrchestrationFocus.js";

export const reviewedPublicationAuthorityKey = (
  namespace: string,
  proposalId: string,
  revision: string,
) => `native-reviewed-publication/${digest([namespace, proposalId, revision])}`;

export interface NativePublicationTarget {
  source: WorkspaceDiscoverySource;
  headBranch: string;
  targetBranch: string;
  draft: boolean;
  scope?: { team?: string; iteration?: string; query?: string };
}

/** Trusted host integrations, never worker-provided receipts or permissions. */
export interface WorkspaceNativeLifecycleHost {
  authorize: MultiProjectHost["authorize"];
  assessPhase: NonNullable<MultiProjectHost["assessPhase"]>;
  afterTask: NonNullable<MultiProjectHost["afterTask"]>;
  validate: MultiProjectHost["validate"];
  observe: MultiProjectHost["observe"];
  /** Create publishes the branch and linked PR; attest verifies both remotely. */
  publisher?(
    target: NativePublicationTarget,
  ): CoworkOrchestrationFactoryOptions["changeRequests"];
}

export function nativePublicationGate(
  configuration: WorkspaceConfiguration,
  proposal: OrchestrationProposal,
  task: OrchestrationTask,
  hostAvailable: boolean,
) {
  const source = configuration.discovery.find(
    (entry) =>
      entry.id === proposal.source.sourceId &&
      entry.projectId === task.projectId,
  );
  const rule = configuration.runtime.changeRequests?.find(
    (entry) => entry.sourceId === source?.id,
  );
  const authentication = source?.authentication;
  const identityBound =
    source?.hub.kind === "github"
      ? authentication?.kind === "github-cli"
      : authentication?.kind === "azure-cli";
  const account =
    authentication?.kind === "github-cli"
      ? authentication.account
      : (authentication?.expectedIdentity ?? "(explicit account required)");
  const missing: string[] = [];
  if (
    !evaluateOrchestrationFocus(configuration.focus, {
      projectId: task.projectId,
      action: "publish-pr",
      ...proposal.source.scope,
    }).allowed
  )
    missing.push(`publish-pr grant for ${task.projectId}`);
  if (!rule)
    missing.push(
      `runtime.changeRequests targetBranch/draft for source ${source?.id ?? proposal.source.sourceId}`,
    );
  if (!identityBound)
    missing.push("matching identity-bound publication account");
  if (!hostAvailable)
    missing.push("trusted native lifecycle/publisher integration");
  const target: NativePublicationTarget | null =
    source && rule && identityBound
      ? {
          source: structuredClone(source),
          headBranch: task.branch,
          targetBranch: rule.targetBranch,
          draft: rule.draft,
          scope: structuredClone(proposal.source.scope),
        }
      : null;
  return {
    target,
    missing,
    evidence: `Publication ${missing.length ? "authorization/integration required" : "prerequisites configured"}: project=${task.projectId}; hub=${JSON.stringify(source?.hub ?? null)}; account=${account}; head=${task.branch}; target=${rule?.targetBranch ?? "(explicit branch required; implementation base is not a PR target)"}; draft=${rule?.draft ?? "(explicit choice required)"}; ${missing.join("; ")}. No push, PR, merge or completion is implied.`,
  };
}
