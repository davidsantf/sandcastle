import { describe, expect, it, vi } from "vitest";
import {
  finalizeDevSquadAdoWorkItem,
  type DevSquadAdoHumanFinalizationDecision,
  type DevSquadAdoPullRequestCompletionStatus,
  type FinalizeDevSquadAdoWorkItemRequest,
} from "./DevSquadAdoHumanFinalization.js";

const request = (
  overrides: Partial<FinalizeDevSquadAdoWorkItemRequest> = {},
): FinalizeDevSquadAdoWorkItemRequest => ({
  workItemId: 137,
  pullRequestId: "24",
  policy: { requireHumanConfirmation: true, requireApproval: true },
  completionWorkItemUpdate: { state: "Closed" },
  ...overrides,
});

const fakes = (
  status: unknown = { mergeState: "completed", approval: "approved" },
  decision: unknown = { status: "confirmed" },
) => {
  const controlPlane = {
    getPullRequestCompletionStatus: vi.fn(
      async () => status as DevSquadAdoPullRequestCompletionStatus,
    ),
    updateWorkItem: vi.fn(async (id: string | number) => ({
      id,
      title: "Item",
      state: "Closed",
    })),
    // Write-shaped provider methods that finalization must never reach.
    completePullRequest: vi.fn(),
    approvePullRequest: vi.fn(),
    addWorkItemComment: vi.fn(),
  };
  const getHumanDecision = vi.fn(
    async () => decision as DevSquadAdoHumanFinalizationDecision,
  );
  return { controlPlane, getHumanDecision };
};

const expectNoProviderFinalization = (
  controlPlane: ReturnType<typeof fakes>["controlPlane"],
) => {
  expect(controlPlane.completePullRequest).not.toHaveBeenCalled();
  expect(controlPlane.approvePullRequest).not.toHaveBeenCalled();
  expect(controlPlane.addWorkItemComment).not.toHaveBeenCalled();
};

describe("finalizeDevSquadAdoWorkItem", () => {
  it("updates the work item once after observed completion and human confirmation", async () => {
    const { controlPlane, getHumanDecision } = fakes();

    const result = await finalizeDevSquadAdoWorkItem(request(), {
      controlPlane,
      getHumanDecision,
    });

    expect(result).toMatchObject({
      kind: "completed",
      reason: "work-item-updated",
      pullRequest: { mergeState: "completed", approval: "approved" },
      workItem: { id: 137, state: "Closed" },
    });
    expect(controlPlane.getPullRequestCompletionStatus).toHaveBeenCalledWith(
      "24",
    );
    expect(getHumanDecision).toHaveBeenCalledWith({
      workItemId: 137,
      pullRequestId: "24",
    });
    expect(controlPlane.updateWorkItem).toHaveBeenCalledTimes(1);
    expect(controlPlane.updateWorkItem).toHaveBeenCalledWith(137, {
      state: "Closed",
    });
    expect(
      controlPlane.getPullRequestCompletionStatus.mock.invocationCallOrder[0],
    ).toBeLessThan(controlPlane.updateWorkItem.mock.invocationCallOrder[0]!);
    expectNoProviderFinalization(controlPlane);
  });

  it("completes under configured policy without consulting a human decision", async () => {
    const { controlPlane } = fakes({
      mergeState: "completed",
      approval: "pending",
    });

    const result = await finalizeDevSquadAdoWorkItem(
      request({
        policy: { requireHumanConfirmation: false, requireApproval: false },
      }),
      { controlPlane },
    );

    expect(result.kind).toBe("completed");
    expect(controlPlane.updateWorkItem).toHaveBeenCalledTimes(1);
  });

  it("reports pending human confirmation with a pending action and no update", async () => {
    const { controlPlane, getHumanDecision } = fakes(undefined, {
      status: "pending",
    });

    const result = await finalizeDevSquadAdoWorkItem(request(), {
      controlPlane,
      getHumanDecision,
    });

    expect(result).toMatchObject({
      kind: "pending",
      reason: "human-confirmation-pending",
      pendingHumanAction: expect.stringContaining("work item 137"),
    });
    expect(controlPlane.updateWorkItem).not.toHaveBeenCalled();
    expectNoProviderFinalization(controlPlane);
  });

  it.each([
    [
      "pull-request-not-completed",
      { mergeState: "active", approval: "approved" },
    ],
    ["approval-pending", { mergeState: "completed", approval: "pending" }],
  ])(
    "waits with %s before asking for human confirmation",
    async (reason, status) => {
      const { controlPlane, getHumanDecision } = fakes(status);

      const result = await finalizeDevSquadAdoWorkItem(request(), {
        controlPlane,
        getHumanDecision,
      });

      expect(result).toMatchObject({ kind: "pending", reason });
      expect(getHumanDecision).not.toHaveBeenCalled();
      expect(controlPlane.updateWorkItem).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "human-rejected",
      { mergeState: "completed", approval: "approved" },
      { status: "rejected" },
    ],
    [
      "pull-request-abandoned",
      { mergeState: "abandoned", approval: "approved" },
      { status: "confirmed" },
    ],
    [
      "approval-rejected",
      { mergeState: "completed", approval: "rejected" },
      { status: "confirmed" },
    ],
    [
      "observation-unavailable",
      { mergeState: "merged", approval: "approved" },
      { status: "confirmed" },
    ],
    [
      "observation-unavailable",
      { mergeState: "completed", approval: "approved" },
      { status: "approved by @reviewer" },
    ],
  ])("blocks finalization with %s", async (reason, status, decision) => {
    const { controlPlane, getHumanDecision } = fakes(status, decision);

    const result = await finalizeDevSquadAdoWorkItem(request(), {
      controlPlane,
      getHumanDecision,
    });

    expect(result).toMatchObject({ kind: "blocked", reason });
    expect(controlPlane.updateWorkItem).not.toHaveBeenCalled();
    expectNoProviderFinalization(controlPlane);
  });

  it("blocks with sanitized output when the observation seam throws", async () => {
    const { controlPlane, getHumanDecision } = fakes();
    controlPlane.getPullRequestCompletionStatus.mockRejectedValueOnce(
      new Error("token=secret provider diagnostic"),
    );

    const result = await finalizeDevSquadAdoWorkItem(request(), {
      controlPlane,
      getHumanDecision,
    });

    expect(result).toMatchObject({
      kind: "blocked",
      reason: "observation-unavailable",
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(controlPlane.updateWorkItem).not.toHaveBeenCalled();
  });

  it.each([
    ["missing decision seam", request(), false],
    ["empty update", request({ completionWorkItemUpdate: {} }), true],
    [
      "unknown update key",
      request({
        completionWorkItemUpdate: {
          state: "Closed",
          merge: true,
        } as never,
      }),
      true,
    ],
    [
      "non-boolean policy",
      request({
        policy: {
          requireHumanConfirmation: "yes",
          requireApproval: true,
        } as never,
      }),
      true,
    ],
    ["empty pull request id", request({ pullRequestId: "" }), true],
  ])(
    "rejects %s before any control-plane call",
    async (_name, input, withDecision) => {
      const { controlPlane, getHumanDecision } = fakes();

      const result = await finalizeDevSquadAdoWorkItem(input, {
        controlPlane,
        ...(withDecision ? { getHumanDecision } : {}),
      });

      expect(result).toMatchObject({
        kind: "blocked",
        reason: "invalid-request",
      });
      expect(
        controlPlane.getPullRequestCompletionStatus,
      ).not.toHaveBeenCalled();
      expect(controlPlane.updateWorkItem).not.toHaveBeenCalled();
    },
  );

  it("reports an uncertain update as pending without retrying", async () => {
    const { controlPlane, getHumanDecision } = fakes();
    controlPlane.updateWorkItem.mockRejectedValueOnce(new Error("timeout"));

    const result = await finalizeDevSquadAdoWorkItem(request(), {
      controlPlane,
      getHumanDecision,
    });

    expect(result).toMatchObject({
      kind: "pending",
      reason: "work-item-update-uncertain",
    });
    expect(controlPlane.updateWorkItem).toHaveBeenCalledTimes(1);
  });
});
