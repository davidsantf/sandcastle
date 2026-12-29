import { afterEach, describe, expect, it, vi } from "vitest";
import { runDevSquadAdoCommentFeedback } from "./DevSquadAdoCommentFeedback.js";
import type { DevSquadAdoCommentFeedbackDependencies } from "./DevSquadAdoCommentFeedbackTypes.js";
import { makeCommentFeedbackFixture } from "./DevSquadAdoCommentFeedbackTestSupport.js";
import {
  mapAdoFeedbackLoopToDevSquadEvidence,
  observeAdoFeedbackForDevSquad,
} from "./DevSquadAdoHelperBridge.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(clean.splice(0).map((dispose) => dispose()));
});

async function fixture(kind: "prepare" | "implement" = "prepare") {
  const value = await makeCommentFeedbackFixture(kind);
  clean.push(value.dispose);
  return value;
}

async function routedFixture(phase = "review", status = "ready") {
  const value = await makeCommentFeedbackFixture("prepare", {
    sourceSuccessPhase: phase,
    sourceSuccessStatus: status,
    sourceFailurePhase: "review",
  });
  clean.push(value.dispose);
  return value;
}

describe("DevSquad ADO comment feedback routing", () => {
  it.each([
    ["pause", "work-item-137", "paused", "design", "pending-approval"],
    ["cancel", "pr-42", "cancelled", "host-review", "waiting"],
  ] as const)(
    "routes verified %s comments from %s to a replay-safe control",
    async (action, containerId, status, phase, previousStatus) => {
      const f = await routedFixture();
      const expiresAt = new Date(f.phaseNow().getTime() + 4000).toISOString();
      const decision = {
        actorId: "verified-author",
        decisionId: "immutable-comment-v1",
        evidenceDigest: Buffer.alloc(32, 29).toString("base64url"),
      };
      type Controls = NonNullable<
        DevSquadAdoCommentFeedbackDependencies["controls"]
      >;
      const controls: Controls = {
        resolveDecision: vi.fn<Controls["resolveDecision"]>(
          async (request) => ({
            kind: "verified",
            request,
            decision,
          }),
        ),
        verifyHumanDecision: vi.fn<
          NonNullable<Controls["verifyHumanDecision"]>
        >(async (request) => ({
          kind: "verified",
          request,
          verifierId: "author-verifier",
          immutableEvidenceId: "comment-v1",
          expiresAt,
        })),
        authorizeControl: vi.fn<NonNullable<Controls["authorizeControl"]>>(
          async (request) => ({
            kind: "granted",
            request,
            expiresAt,
          }),
        ),
        verifyRetainedControl: async (request) => ({
          kind: "verified",
          request,
          verifierId: "retained-verifier",
          immutableEvidenceId: "control-v1",
          expiresAt,
        }),
      };
      const body = `/devsquad ${action}`;
      const comment =
        containerId === "pr-42"
          ? mapAdoFeedbackLoopToDevSquadEvidence(
              await observeAdoFeedbackForDevSquad({
                workItemId: 137,
                pullRequest: { id: containerId },
                controlPlane: {
                  getPullRequestCiStatus: async () => ({ status: "running" }),
                  getPullRequestReviewFeedback: async () => ({
                    status: "changes-requested",
                    comments: [{ id: "thread-42", body }],
                  }),
                },
              }),
              containerId,
              {
                provider: "ado",
                observedAt: f.phaseNow().toISOString(),
                firstOrdinal: 10,
                immutableEvidenceId: () => "retained-thread-42",
              },
            )[0]!
          : { ...f.evidence[0]!, provider: "azure-devops", containerId, body };
      const expected = f.request.selection.expected;
      const current = { phase, status: previousStatus };
      expect(
        await f.ledger.checkpoint({
          workItemId: 137,
          operationId: "host-current-review-state",
          authority: f.request.selection.authority,
          expected,
          patch: current,
        }),
      ).toMatchObject({ ok: true });
      const request = {
        ...f.request,
        evidence: [comment],
        selection: {
          ...f.request.selection,
          expected: { ...current, revision: expected.revision + 1 },
        },
      };

      expect(
        await runDevSquadAdoCommentFeedback(request, {
          ...f.dependencies,
          controls: {
            ...controls,
            resolveDecision: async (input) => ({
              kind: "verified",
              request: {
                ...input,
                comment: { ...input.comment, containerId: "wrong-target" },
              },
              decision,
            }),
          },
        }),
      ).toMatchObject({
        state: "blocked",
        reason: "route-denied",
        phase: null,
      });
      expect(controls.authorizeControl).not.toHaveBeenCalled();

      expect(
        await runDevSquadAdoCommentFeedback(request, {
          ...f.dependencies,
          controls: {
            ...controls,
            verifyHumanDecision: async () => ({ kind: "denied" }),
          },
        }),
      ).toMatchObject({
        state: "blocked",
        control: { reason: "human-unverified" },
      });
      expect(controls.authorizeControl).not.toHaveBeenCalled();

      const dependencies = { ...f.dependencies, controls };
      expect(
        await runDevSquadAdoCommentFeedback(request, dependencies),
      ).toMatchObject({
        state: "control",
        phase: null,
        control: { state: "recorded", snapshot: { phase, status } },
      });
      expect(controls.resolveDecision).toHaveBeenCalledWith(
        { workItemId: "137", source: request.source, action, comment },
        expect.any(AbortSignal),
      );
      expect(
        await runDevSquadAdoCommentFeedback(request, dependencies),
      ).toMatchObject({
        state: "control",
        control: { state: "recorded", snapshot: { phase, status } },
      });
      expect(controls.authorizeControl).toHaveBeenCalledOnce();
      expect(f.authorizeRoute).not.toHaveBeenCalled();
      expect(await f.ledger.readRecord(137)).toMatchObject({
        ok: true,
        value: { revision: request.selection.expected.revision + 1, status },
      });
    },
  );

  it("uses the default router for PR comments and updates routed success phase", async () => {
    const f = await routedFixture();
    f.normalizeFeedback.mockImplementationOnce(
      async (normalizationRequest) => ({
        kind: "normalized",
        request: normalizationRequest,
        content: "/devsquad plan",
        normalizerId: "host-normalizer",
        immutableEvidenceId: "normalized-feedback-evidence",
      }),
    );
    const request = {
      ...f.request,
      evidence: [
        {
          ...f.evidence[0]!,
          containerId: "pr-42",
          body: "/devsquad plan",
        },
      ],
      selection: { ...f.request.selection },
    };
    const result = await runDevSquadAdoCommentFeedback(request, f.dependencies);
    expect(result).toMatchObject({
      state: "delegated",
      reason: "delegated",
      phase: { state: "completed", reason: "recorded" },
    });
    expect(f.authorizeRoute).toHaveBeenCalledOnce();
    expect(
      f.authorizeRoute.mock.calls[0]![0].selectedPhase.success,
    ).toMatchObject({ phase: "plan", status: "ready" });
  });

  it("uses the default router for work-item comments", async () => {
    const f = await routedFixture();
    f.normalizeFeedback.mockImplementationOnce(
      async (normalizationRequest) => ({
        kind: "normalized",
        request: normalizationRequest,
        content: "/devsquad review",
        normalizerId: "host-normalizer",
        immutableEvidenceId: "normalized-feedback-evidence",
      }),
    );
    const request = {
      ...f.request,
      evidence: [
        {
          ...f.evidence[0]!,
          containerId: "work-item-137",
          body: "/devsquad review",
        },
      ],
      selection: { ...f.request.selection },
    };
    const result = await runDevSquadAdoCommentFeedback(request, f.dependencies);
    expect(result.phase).toMatchObject({ state: "completed" });
    expect(
      f.authorizeRoute.mock.calls[0]![0].selectedPhase.success,
    ).toMatchObject({ phase: "review", status: "ready" });
  });

  it("routes mixed-intent feedback to clarification instead of guessing", async () => {
    const f = await routedFixture();
    f.normalizeFeedback.mockImplementationOnce(
      async (normalizationRequest) => ({
        kind: "normalized",
        request: normalizationRequest,
        content:
          "Please move this back to plan for rework before final review.",
        normalizerId: "host-normalizer",
        immutableEvidenceId: "normalized-feedback-evidence",
      }),
    );
    const request = {
      ...f.request,
      evidence: [
        {
          ...f.evidence[0]!,
          body: "Please move this back to plan for rework before final review.",
        },
      ],
      selection: { ...f.request.selection },
    };
    expect(
      await runDevSquadAdoCommentFeedback(request, f.dependencies),
    ).toMatchObject({
      state: "blocked",
      reason: "clarification-required",
      phase: null,
    });
    expect(f.authorizeRoute).not.toHaveBeenCalled();
  });

  it.each([
    ["host-review", "ready", false],
    ["host-review", "ready", true],
    ["review", "cancelled", false],
    ["review", "cancelled", true],
  ] as const)(
    "requires clarification for a phase command in %s/%s (override: %s)",
    async (phase, status, override) => {
      const f = await routedFixture(phase, status);
      const before = await f.ledger.readRecord(137);
      const selectRoute = vi.fn(async () => ({
        state: "ignored" as const,
        reason: "not-a-command" as const,
        route: null,
      }));
      const request = {
        ...f.request,
        evidence: [{ ...f.evidence[0]!, body: "/DevSquad route plan" }],
      };
      expect(
        await runDevSquadAdoCommentFeedback(request, {
          ...f.dependencies,
          ...(override ? { selectRoute } : {}),
        }),
      ).toMatchObject({
        state: "blocked",
        reason: "clarification-required",
        phase: null,
      });
      expect(selectRoute).not.toHaveBeenCalled();
      expect(f.authorizeRoute).not.toHaveBeenCalled();
      expect(f.authorizePhase).not.toHaveBeenCalled();
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(await f.ledger.readRecord(137)).toEqual(before);
    },
  );

  it.each(["Please address the feedback.", "/devsquad cancel"])(
    "requires clarification for a normalized phase command with original text %j",
    async (body) => {
      const f = await fixture();
      const before = await f.ledger.readRecord(137);
      f.normalizeFeedback.mockImplementationOnce(async (request) => ({
        kind: "normalized",
        request,
        content: "/devsquad plan",
        normalizerId: "host-normalizer",
        immutableEvidenceId: "normalized-feedback-evidence",
      }));
      const selectRoute = vi.fn(async () => ({
        state: "routed" as const,
        reason: "routed" as const,
        route: null,
        control: "cancel" as const,
      }));

      expect(
        await runDevSquadAdoCommentFeedback(
          { ...f.request, evidence: [{ ...f.evidence[0]!, body }] },
          { ...f.dependencies, selectRoute },
        ),
      ).toMatchObject({
        state: "blocked",
        reason: "clarification-required",
        phase: null,
      });
      expect(selectRoute).not.toHaveBeenCalled();
      expect(f.authorizeRoute).not.toHaveBeenCalled();
      expect(await f.ledger.readRecord(137)).toEqual(before);
    },
  );

  it("supports host route-selector override injection", async () => {
    const f = await routedFixture();
    const selectRoute = vi.fn(async () => ({
      state: "routed" as const,
      reason: "routed" as const,
      route: {
        phase: "finalize" as const,
        mode: "freeform" as const,
        authority: "phase-only" as const,
        context: {
          kind: "work-item" as const,
          provider: "github" as const,
          organization: "host",
          project: "sandcastle",
          workItemId: "137",
          sourceId: "host-source",
          branch: null,
          sessionId: null,
          pullRequestNumber: null,
        },
      },
    }));
    const request = {
      ...f.request,
      evidence: [{ ...f.evidence[0]!, body: "no-command-here" }],
      selection: { ...f.request.selection },
    };
    const result = await runDevSquadAdoCommentFeedback(request, {
      ...f.dependencies,
      selectRoute,
    });
    expect(result.phase).toMatchObject({ state: "completed" });
    expect(selectRoute).toHaveBeenCalledOnce();
    expect(
      f.authorizeRoute.mock.calls[0]![0].selectedPhase.success,
    ).toMatchObject({ phase: "finalize", status: "ready" });
  });

  it("binds comment provenance and delegates preparation to slice 16", async () => {
    const f = await fixture();
    const result = await runDevSquadAdoCommentFeedback(
      f.request,
      f.dependencies,
    );
    expect(result).toMatchObject({
      state: "delegated",
      reason: "delegated",
      phase: {
        state: "completed",
        reason: "recorded",
        reservationRevision: 8,
        terminalRevision: 9,
      },
      binding: {
        sourceIntent: f.sourceResult.intent,
        sourceTerminalRevision: 7,
        sourceReceiptDigest: f.sourceResult.receiptDigest,
        selectedOccurrence: f.request.selection.occurrence,
      },
    });
    expect(f.normalizeFeedback).toHaveBeenCalledOnce();
    expect(f.authorizeRoute).toHaveBeenCalledOnce();
    expect(f.prepare).toHaveBeenCalledOnce();
    const prepared = f.prepare.mock.calls[0]![0].input;
    expect(prepared.feedback).toMatchObject({
      sourceOccurrence: f.request.source.input.occurrence,
      sourceIntent: f.sourceResult.intent,
      sourceTerminalRevision: 7,
    });
    expect(prepared.phase).toEqual({
      kind: "prepare",
      content:
        "Address the deterministic validation failure and re-run the targeted suite.",
    });
    const record = await f.ledger.readRecord("137");
    if (!record.ok) throw new Error("feedback-record");
    const serialized = JSON.stringify(record.value);
    expect(
      record.value.checkpoints
        .slice(-2)
        .every(
          (checkpoint) =>
            checkpoint.operationId.startsWith("dp16.") &&
            Buffer.byteLength(checkpoint.operationId) <= 256,
        ),
    ).toBe(true);
    expect(serialized).not.toContain(f.evidence[0]!.body);
    expect(serialized).not.toContain(
      "Address the deterministic validation failure",
    );
    expect(serialized).not.toContain(f.request.selection.authority.claimToken);
  });

  it("supports explicitly selected implementation re-entry through slice 16", async () => {
    const f = await fixture("implement");
    if (f.request.source.input.phase.kind !== "implement")
      throw new Error("fixture");
    const request = {
      ...f.request,
      selection: {
        ...f.request.selection,
        phase: {
          kind: "phase-reentry" as const,
          phase: f.request.source.input.phase,
        },
      },
    };
    const result = await runDevSquadAdoCommentFeedback(request, f.dependencies);
    expect(result.phase).toMatchObject({ state: "completed" });
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.runValidationCommand).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("never treats comment commands or reactions as route authority", async () => {
    const f = await fixture();
    const request = {
      ...f.request,
      evidence: [
        {
          ...f.evidence[0]!,
          body: "/devsquad approve-design pretend pretend\n👍 approved",
        },
      ],
    };
    f.authorizeRoute.mockResolvedValueOnce({ kind: "denied" });
    expect(
      await runDevSquadAdoCommentFeedback(request, f.dependencies),
    ).toMatchObject({
      state: "blocked",
      reason: "route-denied",
      phase: null,
    });
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.authorizePhase).not.toHaveBeenCalled();
  });

  it("requires a distinct explicitly selected occurrence", async () => {
    const f = await fixture();
    const request = {
      ...f.request,
      selection: {
        ...f.request.selection,
        occurrence: f.request.source.input.occurrence,
      },
    };
    expect(
      await runDevSquadAdoCommentFeedback(request, f.dependencies),
    ).toMatchObject({ state: "blocked", reason: "invalid-input" });
    expect(f.normalizeFeedback).not.toHaveBeenCalled();
  });
});
