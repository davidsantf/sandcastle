import { afterEach, describe, expect, it, vi } from "vitest";
import { publishAdoPullRequest } from "./AdoPullRequestPublisher.js";
import type { AdoCiStatus, AdoReviewFeedback } from "./AdoTeam.js";
import { runDevSquadAdoCommentFeedback } from "./DevSquadAdoCommentFeedback.js";
import { makeCommentFeedbackFixture } from "./DevSquadAdoCommentFeedbackTestSupport.js";
import {
  mapAdoFeedbackLoopToDevSquadEvidence,
  observeAdoFeedbackForDevSquad,
  parseAdoPullRequestPublication,
  prepareAdoPullRequestPublication,
} from "./DevSquadAdoHelperBridge.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(clean.splice(0).map((dispose) => dispose()));
});

const changesRequested: AdoReviewFeedback = {
  status: "changes-requested",
  comments: [
    { id: "thread-3", author: "reviewer", body: "Add a regression test." },
    { id: "thread-4", body: "Rename the helper.", filePath: "src/a.ts" },
  ],
};

const fakeControlPlane = (
  review: AdoReviewFeedback = changesRequested,
  ci: AdoCiStatus = { status: "running" },
) => ({
  getPullRequestCiStatus: vi.fn(async () => ci),
  getPullRequestReviewFeedback: vi.fn(async () => review),
  addWorkItemComment: vi.fn(),
  updateWorkItem: vi.fn(),
  createPullRequest: vi.fn(),
});

const provenance = {
  provider: "ado",
  observedAt: "2026-12-29T00:00:00.000Z",
  firstOrdinal: 10,
  immutableEvidenceId: ({ commentId }: { commentId: string }) =>
    `retained-${commentId}`,
};

describe("observeAdoFeedbackForDevSquad", () => {
  it("runs the existing feedback loop without any write capability", async () => {
    const controlPlane = fakeControlPlane();
    const result = await observeAdoFeedbackForDevSquad({
      controlPlane,
      workItemId: 42,
      pullRequest: { id: "pr-42" },
    });
    expect(result.kind).toBe("local-action-required");
    expect(controlPlane.getPullRequestReviewFeedback).toHaveBeenCalledWith(
      "pr-42",
    );
    expect(controlPlane.addWorkItemComment).not.toHaveBeenCalled();
    expect(controlPlane.updateWorkItem).not.toHaveBeenCalled();
    expect(controlPlane.createPullRequest).not.toHaveBeenCalled();
    expect(result.comments).toEqual([]);
    expect(result.updatedWorkItems).toEqual([]);
  });

  it("rejects attempts to enable work-item writes", async () => {
    const controlPlane = fakeControlPlane();
    await expect(
      observeAdoFeedbackForDevSquad({
        controlPlane,
        workItemId: 42,
        pullRequest: { id: "pr-42" },
        recordProgressComment: true,
      } as never),
    ).rejects.toThrow(/read-only/);
    expect(controlPlane.getPullRequestCiStatus).not.toHaveBeenCalled();
  });
});

describe("mapAdoFeedbackLoopToDevSquadEvidence", () => {
  it("maps actionable review comments in provider order with stable versions", async () => {
    const result = await observeAdoFeedbackForDevSquad({
      controlPlane: fakeControlPlane(),
      workItemId: 42,
      pullRequest: { id: "pr-42" },
    });
    const evidence = mapAdoFeedbackLoopToDevSquadEvidence(
      result,
      "pr-42",
      provenance,
    );
    expect(evidence.map((e) => [e.eventId, e.ordinal, e.body])).toEqual([
      ["thread-3", 10, "Add a regression test."],
      ["thread-4", 11, "Rename the helper."],
    ]);
    expect(evidence[0]).toMatchObject({
      kind: "review-feedback",
      provider: "ado",
      containerId: "pr-42",
      immutableEvidenceId: "retained-thread-3",
    });
    const edited = mapAdoFeedbackLoopToDevSquadEvidence(
      await observeAdoFeedbackForDevSquad({
        controlPlane: fakeControlPlane({
          ...changesRequested,
          comments: [{ ...changesRequested.comments[0]!, body: "Edited." }],
        }),
        workItemId: 42,
        pullRequest: { id: "pr-42" },
      }),
      "pr-42",
      provenance,
    );
    expect(edited[0]!.eventVersion).not.toBe(evidence[0]!.eventVersion);
  });

  it("maps CI-only or settled results to no evidence", async () => {
    const result = await observeAdoFeedbackForDevSquad({
      controlPlane: fakeControlPlane(
        { status: "approved" },
        { status: "failed", summary: "unit tests failed" },
      ),
      workItemId: 42,
      pullRequest: { id: "pr-42" },
    });
    expect(result.kind).toBe("local-action-required");
    expect(
      mapAdoFeedbackLoopToDevSquadEvidence(result, "pr-42", provenance),
    ).toEqual([]);
  });

  it("fails closed instead of inventing identity or exceeding bounds", async () => {
    const observe = (review: AdoReviewFeedback) =>
      observeAdoFeedbackForDevSquad({
        controlPlane: fakeControlPlane(review),
        workItemId: 42,
        pullRequest: { id: "pr-42" },
      });
    const noId = await observe({
      status: "changes-requested",
      comments: [{ body: "missing id" }],
    });
    expect(() =>
      mapAdoFeedbackLoopToDevSquadEvidence(noId, "pr-42", provenance),
    ).toThrow(/stable review comment id/);
    const huge = await observe({
      status: "changes-requested",
      comments: [{ id: "t", body: "x".repeat(4097) }],
    });
    expect(() =>
      mapAdoFeedbackLoopToDevSquadEvidence(huge, "pr-42", provenance),
    ).toThrow(/bytes/);
    const nfd = await observe({
      status: "changes-requested",
      comments: [{ id: "t", body: "cafe\u0301" }],
    });
    expect(() =>
      mapAdoFeedbackLoopToDevSquadEvidence(nfd, "pr-42", provenance),
    ).toThrow(/NFC/);
    const tooMuch = await observe({
      status: "changes-requested",
      comments: Array.from({ length: 33 }, (_, i) => ({
        id: `t${i}`,
        body: "x".repeat(4096),
      })),
    });
    expect(() =>
      mapAdoFeedbackLoopToDevSquadEvidence(tooMuch, "pr-42", provenance),
    ).toThrow(/in total/);
    const ok = await observe(changesRequested);
    expect(() =>
      mapAdoFeedbackLoopToDevSquadEvidence(ok, "pr-42", {
        ...provenance,
        immutableEvidenceId: () => "same",
      }),
    ).toThrow(/unique immutable/);
    expect(
      mapAdoFeedbackLoopToDevSquadEvidence(ok, "pr-42", {
        ...provenance,
        firstOrdinal: Number.MAX_SAFE_INTEGER - 1,
      }).at(-1)!.ordinal,
    ).toBe(Number.MAX_SAFE_INTEGER);
    expect(() =>
      mapAdoFeedbackLoopToDevSquadEvidence(ok, "pr-42", {
        ...provenance,
        firstOrdinal: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow(/safe range/);
    expect(() =>
      mapAdoFeedbackLoopToDevSquadEvidence(ok, "pr-42", {
        ...provenance,
        observedAt: "2026-12-29",
      }),
    ).toThrow(/observedAt/);
  });

  it("feeds the existing comment-feedback route as untrusted evidence", async () => {
    const f = await makeCommentFeedbackFixture();
    clean.push(f.dispose);
    const evidence = mapAdoFeedbackLoopToDevSquadEvidence(
      await observeAdoFeedbackForDevSquad({
        controlPlane: fakeControlPlane(),
        workItemId: f.request.workItemId,
        pullRequest: { id: "pr-42" },
      }),
      "pr-42",
      { ...provenance, observedAt: f.evidence[0]!.observedAt },
    );
    const result = await runDevSquadAdoCommentFeedback(
      { ...f.request, evidence },
      f.dependencies,
    );
    expect(result).toMatchObject({
      state: "delegated",
      phase: { state: "completed" },
    });
    expect(f.normalizeFeedback.mock.calls[0]![0].evidence).toEqual(evidence);
    expect(f.authorizeRoute).toHaveBeenCalledOnce();
  });
});

describe("prepareAdoPullRequestPublication", () => {
  const options = {
    title: "DevSquad change",
    sourceBranch: "refs/heads/feature",
    targetBranch: "refs/heads/main",
    workItemIds: [42],
    draft: true,
    workItemComments: [{ workItemId: 42, body: "PR prepared" }],
    workItemUpdates: [{ workItemId: 42, update: { state: "Active" } }],
  };

  it("produces deterministic content that round-trips into the existing publisher", async () => {
    const a = prepareAdoPullRequestPublication(options);
    const b = prepareAdoPullRequestPublication({
      workItemUpdates: options.workItemUpdates,
      workItemComments: options.workItemComments,
      draft: true,
      workItemIds: [42],
      targetBranch: options.targetBranch,
      sourceBranch: options.sourceBranch,
      title: options.title,
    });
    expect(a).toEqual(b);
    expect(a.digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const parsed = parseAdoPullRequestPublication(a.content, a.digest);
    expect(parsed).toMatchObject(options);

    const controlPlane = fakeControlPlane();
    controlPlane.createPullRequest.mockResolvedValue({
      id: "pr-1",
      title: options.title,
      sourceBranch: options.sourceBranch,
      targetBranch: options.targetBranch,
    });
    controlPlane.addWorkItemComment.mockResolvedValue({});
    controlPlane.updateWorkItem.mockResolvedValue({});
    await publishAdoPullRequest(controlPlane, parsed);
    expect(controlPlane.createPullRequest).toHaveBeenCalledWith({
      title: options.title,
      description: undefined,
      sourceBranch: options.sourceBranch,
      targetBranch: options.targetBranch,
      workItemIds: [42],
      draft: true,
    });
  });

  it("rejects malformed options, tampered content and digest mismatch", () => {
    expect(() =>
      prepareAdoPullRequestPublication({ ...options, title: " " }),
    ).toThrow(/title/);
    expect(() =>
      prepareAdoPullRequestPublication({
        ...options,
        autoComplete: true,
      } as never),
    ).toThrow(/unknown options field 'autoComplete'/);
    const prepared = prepareAdoPullRequestPublication(options);
    expect(() =>
      parseAdoPullRequestPublication(prepared.content, "x".repeat(43)),
    ).toThrow(/digest mismatch/);
    expect(() =>
      parseAdoPullRequestPublication(
        JSON.stringify(JSON.parse(prepared.content), null, 2),
      ),
    ).toThrow(/not canonical/);
  });
});
