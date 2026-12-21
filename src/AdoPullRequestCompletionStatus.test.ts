import { describe, expect, it, vi } from "vitest";
import {
  createAdoMcpControlPlaneAdapter,
  type AdoMcpControlPlaneConfig,
  type AdoMcpToolRequest,
} from "./AdoMcpControlPlaneAdapter.js";
import {
  mapAdoPullRequestCompletionStatus,
  type AdoPullRequestStatusPayload,
} from "./AdoPullRequestCompletionStatus.js";
import { finalizeDevSquadAdoWorkItem } from "./DevSquadAdoHumanFinalization.js";

// Shapes follow the Azure DevOps GitPullRequest REST payload.
const recorded = (
  status: string,
  reviewers: ReadonlyArray<{ vote: number; isRequired?: boolean }> = [],
) => ({
  pullRequestId: 24,
  status,
  isDraft: false,
  mergeStatus: "succeeded",
  reviewers: reviewers.map((reviewer, index) => ({
    id: `reviewer-${index}`,
    displayName: `Reviewer ${index}`,
    ...reviewer,
  })),
});

describe("mapAdoPullRequestCompletionStatus", () => {
  it.each([
    ["completed", [{ vote: 10 }], "completed", "approved"],
    ["completed", [{ vote: 5, isRequired: true }], "completed", "approved"],
    ["active", [{ vote: 10 }, { vote: 0 }], "active", "approved"],
    ["Active", [], "active", "pending"],
    ["active", [{ vote: 0 }], "active", "pending"],
    ["active", [{ vote: 10 }, { vote: -5 }], "active", "pending"],
    [
      "completed",
      [{ vote: 10 }, { vote: 0, isRequired: true }],
      "completed",
      "pending",
    ],
    ["active", [{ vote: 10 }, { vote: -10 }], "active", "rejected"],
    ["abandoned", [{ vote: -10 }], "abandoned", "rejected"],
  ] as const)(
    "maps %s with votes %j to %s/%s",
    (status, reviewers, mergeState, approval) => {
      expect(
        mapAdoPullRequestCompletionStatus(recorded(status, reviewers)),
      ).toEqual({ mergeState, approval });
    },
  );

  it.each([
    ["unknown status", recorded("notSet")],
    ["missing status", { reviewers: [] }],
    ["unknown vote", recorded("completed", [{ vote: 7 }])],
    ["non-array reviewers", { status: "completed", reviewers: {} }],
    [
      "non-boolean isRequired",
      { status: "completed", reviewers: [{ vote: 10, isRequired: "yes" }] },
    ],
    ["non-object payload", "completed"],
    ["sparse reviewers", { status: "completed", reviewers: [, { vote: 10 }] }],
    [
      "accessor status",
      Object.defineProperty({}, "status", { get: () => "completed" }),
    ],
  ])("fails closed on %s", (_, payload) => {
    expect(() => mapAdoPullRequestCompletionStatus(payload)).toThrow();
  });
});

describe("ADO MCP adapter getPullRequestCompletionStatus", () => {
  const baseConfig = (
    invoke: AdoMcpControlPlaneConfig["transport"]["invoke"],
    pullRequestStatus?: (value: unknown) => AdoPullRequestStatusPayload,
  ): AdoMcpControlPlaneConfig & { readonly access: "write" } => ({
    orgName: "test-org",
    project: "test-project",
    repositoryId: "test-repo",
    access: "write",
    transport: { invoke },
    decoders: {
      workItem: (value) => value as { id: number; title: string },
      updatedWorkItem: (value) =>
        value as { id: number; title: string; state: string },
      comment: () => {
        throw new Error("unused");
      },
      pullRequest: () => {
        throw new Error("unused");
      },
      ciStatus: () => {
        throw new Error("unused");
      },
      reviewFeedback: () => {
        throw new Error("unused");
      },
      ...(pullRequestStatus ? { pullRequestStatus } : {}),
    },
    queries: { ciStatus: () => ({}), reviewFeedback: () => ({}) },
  });
  const unwrap = (value: unknown) =>
    (value as { pullRequest: AdoPullRequestStatusPayload }).pullRequest;

  it("reads through the allowlisted read-only PR get tool with fixed scope", async () => {
    const invoke = vi.fn(async (_request: AdoMcpToolRequest) => ({
      pullRequest: recorded("completed", [{ vote: 10 }]),
    }));
    const adapter = createAdoMcpControlPlaneAdapter({
      ...baseConfig(invoke, unwrap),
      access: "read-only",
    });
    await expect(adapter.getPullRequestCompletionStatus("24")).resolves.toEqual(
      { mergeState: "completed", approval: "approved" },
    );
    expect(invoke.mock.calls.map(([request]) => request)).toEqual([
      {
        tool: "ado-repo_pull_request",
        arguments: {
          action: "get",
          orgName: "test-org",
          project: "test-project",
          repositoryId: "test-repo",
          pullRequestId: "24",
        },
      },
    ]);
  });

  it("fails closed without a decoder, on unknown states, and on transport errors", async () => {
    const invoke = vi.fn(async () => ({ pullRequest: recorded("notSet") }));
    await expect(
      createAdoMcpControlPlaneAdapter(
        baseConfig(invoke),
      ).getPullRequestCompletionStatus("24"),
    ).rejects.toThrow("decoder not configured");
    expect(invoke).not.toHaveBeenCalled();
    await expect(
      createAdoMcpControlPlaneAdapter(
        baseConfig(invoke, unwrap),
      ).getPullRequestCompletionStatus("24"),
    ).rejects.toThrow("invalid ADO MCP response");
    const failing = vi.fn(async () => {
      throw new Error("token=secret");
    });
    await expect(
      createAdoMcpControlPlaneAdapter(
        baseConfig(failing, unwrap),
      ).getPullRequestCompletionStatus("24"),
    ).rejects.toThrow(/^ADO MCP operation failed$/);
    expect(() =>
      createAdoMcpControlPlaneAdapter({
        ...baseConfig(invoke),
        decoders: {
          ...baseConfig(invoke).decoders,
          pullRequestStatus: "nope" as never,
        },
      }),
    ).toThrow("invalid ADO MCP adapter configuration");
  });

  const finalize = async (payload: unknown) => {
    const invoke = vi.fn(async (request: AdoMcpToolRequest) =>
      request.tool === "ado-repo_pull_request"
        ? { pullRequest: payload }
        : { id: 137, title: "Item", state: "Closed" },
    );
    const adapter = createAdoMcpControlPlaneAdapter(baseConfig(invoke, unwrap));
    const result = await finalizeDevSquadAdoWorkItem(
      {
        workItemId: 137,
        pullRequestId: "24",
        policy: { requireHumanConfirmation: true, requireApproval: true },
        completionWorkItemUpdate: { state: "Closed" },
      },
      {
        controlPlane: adapter,
        getHumanDecision: async () => ({ status: "confirmed" }),
      },
    );
    return {
      result,
      tools: invoke.mock.calls.map(([request]) => request.tool),
    };
  };

  it("composes with finalization: completed and approved PR updates the work item", async () => {
    const { result, tools } = await finalize(
      recorded("completed", [{ vote: 10, isRequired: true }]),
    );
    expect(result.kind).toBe("completed");
    expect(tools).toEqual(["ado-repo_pull_request", "ado-wit_work_item_write"]);
  });

  it.each([
    ["active PR", recorded("active", [{ vote: 10 }]), "pending"],
    ["abandoned PR", recorded("abandoned", [{ vote: 10 }]), "blocked"],
    ["rejected review", recorded("completed", [{ vote: -10 }]), "blocked"],
    ["unknown status", recorded("notSet", [{ vote: 10 }]), "blocked"],
  ])(
    "composes with finalization: %s does not update the work item",
    async (_, payload, kind) => {
      const { result, tools } = await finalize(payload);
      expect(result.kind).toBe(kind);
      expect(tools).toEqual(["ado-repo_pull_request"]);
    },
  );
});
