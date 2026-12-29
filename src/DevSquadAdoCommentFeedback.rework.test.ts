import { afterEach, describe, expect, it, vi } from "vitest";
import {
  recoverDevSquadAdoCommentFeedback,
  runDevSquadAdoCommentFeedback,
} from "./DevSquadAdoCommentFeedback.js";
import type {
  DevSquadAdoCommentFeedbackDependencies,
  RunDevSquadAdoCommentFeedbackRequest,
} from "./DevSquadAdoCommentFeedbackTypes.js";
import { makeCommentFeedbackFixture } from "./DevSquadAdoCommentFeedbackTestSupport.js";
import {
  routeDevSquadAdoFeedbackPhase,
  type DevSquadAdoFeedbackSourceContext,
} from "./DevSquadAdoFeedbackRouting.js";
import type { CheckpointDevSquadAdoWorkflowInput } from "./DevSquadAdoWorkflowLedger.js";
import type { DevSquadSandcastleExecutionSeam } from "./DevSquadSandcastleExecutionAdapter.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(clean.splice(0).map((dispose) => dispose()));
});
const pullRequest = {
  id: "tracker:opaque:991",
  url: "https://example.test/pr/42",
};

async function fixture(
  kind: DevSquadAdoFeedbackSourceContext["kind"] = "pull-request",
) {
  const f = await makeCommentFeedbackFixture("implement", {
    sourceSuccessPhase: "review",
  });
  clean.push(f.dispose);
  const phase = f.request.source.input.phase;
  if (phase.kind !== "implement") throw new Error("implementation fixture");
  const { sourceBranch, targetBranch } = phase.execution.branch;
  const references = {
    branch: sourceBranch,
    sessionId: "session-id",
    pullRequest,
  };
  const original = f.request.selection.expected;
  const patch = {
    branch: references.branch,
    sessionId: references.sessionId,
    pullRequest,
    worktreePath: phase.execution.repo.worktreePath,
  };
  async function checkpoint(
    expected: typeof original,
    data: CheckpointDevSquadAdoWorkflowInput["patch"],
    operationId: string,
  ) {
    expect(
      await f.ledger.checkpoint({
        workItemId: 137,
        operationId,
        authority: f.request.selection.authority,
        expected,
        patch: { phase: expected.phase, status: expected.status, ...data },
      }),
    ).toMatchObject({ ok: true });
  }
  await checkpoint(original, patch, "host-retained-rework-target");

  const common = {
    provider: "azure-devops" as const,
    workItemId: "137",
    sourceId: "immutable-event-source",
    sessionId: references.sessionId,
    pullRequestNumber: 42,
  };
  const context: DevSquadAdoFeedbackSourceContext =
    kind === "pull-request"
      ? {
          ...common,
          kind,
          repository: "projects/engineering",
          sourceBranch,
          targetBranch,
        }
      : {
          ...common,
          kind,
          organization: "org",
          project: "engineering",
          branch: sourceBranch,
        };
  const verifyReworkSource = vi.fn<
    NonNullable<DevSquadAdoCommentFeedbackDependencies["verifyReworkSource"]>
  >(async (request) => ({
    kind: "verified",
    request,
    context,
    immutableEvidenceId: "host-association-v1",
  }));
  const selectRoute = vi.fn<
    NonNullable<DevSquadAdoCommentFeedbackDependencies["selectRoute"]>
  >(async (input) => routeDevSquadAdoFeedbackPhase(input));
  const resume = vi.fn<DevSquadSandcastleExecutionSeam>(async () => ({
    branch: sourceBranch,
    sessionId: references.sessionId,
    commits: [{ sha: "b".repeat(40) }],
  }));
  const evidence = {
    ...f.evidence[0]!,
    provider: "ado",
    containerId: kind === "pull-request" ? "row:pr-991" : "work-item-137",
    kind:
      kind === "pull-request"
        ? ("review-feedback" as const)
        : ("comment" as const),
    body: "/devsquad implement",
  };
  f.normalizeFeedback.mockImplementation(async (request) => ({
    kind: "normalized",
    request,
    content: evidence.body,
    normalizerId: "host-normalizer",
    immutableEvidenceId: "normalized-rework",
  }));
  const request: RunDevSquadAdoCommentFeedbackRequest = {
    ...f.request,
    evidence: [evidence],
    selection: {
      ...f.request.selection,
      expected: { ...original, revision: original.revision + 1 },
      phase: {
        kind: "continue-rework",
        phase: {
          ...phase,
          execution: {
            ...phase.execution,
            bounds: { ...phase.execution.bounds, maxIterations: 1 },
          },
        },
      },
    },
  };
  const dependencies: DevSquadAdoCommentFeedbackDependencies = {
    ...f.dependencies,
    verifyReworkSource,
    selectRoute,
    phase: {
      ...f.dependencies.phase,
      execution: { ...f.dependencies.phase.execution, resume },
    },
  };
  const recover = (
    selectedPhase: Parameters<
      typeof recoverDevSquadAdoCommentFeedback
    >[0]["selectedPhase"],
  ) =>
    recoverDevSquadAdoCommentFeedback(
      { workItemId: request.workItemId, source: request.source, selectedPhase },
      {
        phase: {
          ledger: f.ledger,
          verifyTerminalReceipt: f.verifyTerminalReceipt,
          utcNow: f.dependencies.utcNow,
        },
      },
    );
  return {
    ...f,
    checkpoint,
    references,
    context,
    verifyReworkSource,
    selectRoute,
    resume,
    request,
    dependencies,
    recover,
  };
}

describe("DevSquad ADO same-context rework", () => {
  it.each(["pull-request", "work-item"] as const)(
    "binds verified %s context through selection, authorization, resume and receipt recovery",
    async (kind) => {
      const f = await fixture(kind);
      const result = await runDevSquadAdoCommentFeedback(
        f.request,
        f.dependencies,
      );
      expect(result.phase).toMatchObject({
        state: "completed",
        reason: "recorded",
      });
      expect(f.verifyReworkSource).toHaveBeenCalledWith(
        expect.objectContaining({
          references: f.references,
          evidence: f.request.evidence,
        }),
        expect.any(AbortSignal),
      );
      expect(f.selectRoute.mock.calls[0]?.[0].context).toEqual(f.context);
      const grant = f.authorizeRoute.mock.calls[0]![0];
      expect(grant.reworkSource?.context).toEqual(f.context);
      expect(grant.selectedPhase.feedback?.rework).toEqual({
        ...f.references,
        sourceEvidenceDigest: expect.any(String),
      });
      for (const action of ["reserve", "dispatch", "complete"]) {
        expect(f.authorizePhase).toHaveBeenCalledWith(
          expect.objectContaining({ action, input: grant.selectedPhase }),
          expect.any(AbortSignal),
        );
      }
      expect(f.resume).toHaveBeenCalledOnce();
      expect(f.resume.mock.calls[0]?.[0].request.rework).toEqual(f.references);
      expect(f.execute).not.toHaveBeenCalled();
      expect(await f.ledger.readRecord(137)).toMatchObject({
        ok: true,
        value: {
          branch: f.references.branch,
          session: { current: f.references.sessionId },
          pullRequest,
        },
      });

      await f.checkpoint(
        {
          phase: "implement",
          status: "ready",
          revision: result.phase!.terminalRevision!,
        },
        {
          sessionId: "later-session",
          pullRequest: { id: "later-pr", url: pullRequest.url },
        },
        "host-advanced-context-after-rework",
      );
      expect((await f.recover(grant.selectedPhase)).phase).toMatchObject({
        state: "completed",
        intent: result.phase!.intent,
        receiptDigest: result.phase!.receiptDigest,
      });
      expect(f.verifyTerminalReceipt.mock.lastCall?.[0].input).toEqual(
        grant.selectedPhase,
      );
      const feedback = grant.selectedPhase.feedback!;
      expect(
        (
          await f.recover({
            ...grant.selectedPhase,
            feedback: {
              ...feedback,
              rework: {
                ...feedback.rework!,
                pullRequest: { ...pullRequest, id: "later-pr" },
              },
            },
          })
        ).phase,
      ).toMatchObject({ state: "blocked", reason: "intent-conflict" });
      expect(f.verifyReworkSource).toHaveBeenCalledOnce();
      expect(f.authorizeRoute).toHaveBeenCalledOnce();
      expect(f.resume).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "missing-session",
    "stale-revision",
    "wrong-branch",
    "wrong-pr-proof",
    "mutated-override",
  ] as const)(
    "blocks %s before authorization or dispatch",
    async (scenario) => {
      const f = await fixture();
      let request = f.request;
      const expected = request.selection.expected;
      if (
        scenario === "missing-session" ||
        scenario === "stale-revision" ||
        scenario === "wrong-branch"
      ) {
        await f.checkpoint(
          expected,
          scenario === "missing-session"
            ? { sessionId: null }
            : { branch: "different-branch" },
          "host-updated-retained-references",
        );
        if (scenario !== "stale-revision")
          request = {
            ...request,
            selection: {
              ...request.selection,
              expected: { ...expected, revision: expected.revision + 1 },
            },
          };
      }
      if (scenario === "wrong-pr-proof")
        f.verifyReworkSource.mockImplementationOnce(async (input) => ({
          kind: "verified",
          request: {
            ...input,
            references: {
              ...input.references,
              pullRequest: { ...pullRequest, id: "other-pr" },
            },
          },
          context: f.context,
          immutableEvidenceId: "mismatched-pr",
        }));
      if (scenario === "mutated-override")
        f.selectRoute.mockImplementationOnce(async (input) =>
          routeDevSquadAdoFeedbackPhase({
            ...input,
            context: { ...input.context, pullRequestNumber: 99 },
          }),
        );
      const before = await f.ledger.readRecord(137);
      expect(
        await runDevSquadAdoCommentFeedback(request, f.dependencies),
      ).toMatchObject({
        state: "blocked",
        reason: "rework-context-unverified",
        phase: null,
      });
      expect(f.authorizeRoute).not.toHaveBeenCalled();
      expect(f.authorizePhase).not.toHaveBeenCalled();
      expect(f.resume).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(await f.ledger.readRecord(137)).toEqual(before);
    },
  );

  it("does not fall back to a fresh execution seam when resume is unavailable", async () => {
    const f = await fixture();
    const before = await f.ledger.readRecord(137);
    const result = await runDevSquadAdoCommentFeedback(f.request, {
      ...f.dependencies,
      phase: {
        ...f.dependencies.phase,
        execution: {
          execute: f.execute,
          runValidationCommand: f.runValidationCommand,
        },
      },
    });
    expect(result.phase).toMatchObject({
      state: "blocked",
      reason: "resume-unavailable",
    });
    expect(f.authorizePhase).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(await f.ledger.readRecord(137)).toEqual(before);
  });

  it("rejects a stale context if references change during route authorization", async () => {
    const f = await fixture();
    f.authorizeRoute.mockImplementationOnce(async (request) => {
      await f.checkpoint(
        f.request.selection.expected,
        {
          pullRequest: { ...pullRequest, id: "replacement-pr" },
        },
        "host-updated-pr-during-route",
      );
      return {
        kind: "granted",
        request,
        expiresAt: new Date(f.phaseNow().getTime() + 4000).toISOString(),
      };
    });
    const result = await runDevSquadAdoCommentFeedback(
      f.request,
      f.dependencies,
    );
    expect(result.phase).toMatchObject({
      state: "blocked",
      reason: "state-conflict",
    });
    expect(f.authorizePhase).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("keeps a mismatched returned session consumed without recording a success", async () => {
    const f = await fixture();
    f.resume.mockResolvedValueOnce({
      branch: f.references.branch,
      sessionId: "replacement-session",
    });
    const result = await runDevSquadAdoCommentFeedback(
      f.request,
      f.dependencies,
    );
    expect(result.phase).toMatchObject({
      state: "pending",
      reason: "dependency-failed",
    });
    expect(result.phase?.terminalRevision).toBeUndefined();
    expect(f.runValidationCommand).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    const selected = f.authorizeRoute.mock.calls[0]![0].selectedPhase;
    expect((await f.recover(selected)).phase).toMatchObject({
      state: "pending",
      reason: "attempt-consumed",
      intent: result.phase!.intent,
    });
    expect(f.resume).toHaveBeenCalledOnce();
  });
});
