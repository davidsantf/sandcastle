import { describe, expect, it, vi } from "vitest";
import { runDevSquadAdoPhaseStep } from "./DevSquadAdoPhaseStep.js";
import type {
  DevSquadAdoPhaseDependencies,
  RunDevSquadAdoPhaseRequest,
} from "./DevSquadAdoPhaseTypes.js";

function request(): RunDevSquadAdoPhaseRequest {
  return {
    workItemId: "137",
    occurrence: Buffer.alloc(32, 19).toString("base64url"),
    plugin: { id: "devsquad", version: "16.0.0" },
    expected: { revision: 5, phase: "host-selected", status: "ready" },
    success: { phase: "host-selected-next", status: "ready" },
    failure: { phase: "host-selected-recovery", status: "failed" },
    phase: { kind: "prepare", content: "phase payload" },
    authority: {
      ownerId: "host-owner",
      claimToken: Buffer.alloc(32, 7).toString("base64url"),
      fencingValue: 3,
    },
  };
}

function phaseDependencies(): DevSquadAdoPhaseDependencies {
  return {
    ledger: {
      readRecord: async () => ({
        ok: false,
        error: { kind: "record-not-found" },
      }),
      checkpoint: async () => ({
        ok: false,
        error: { kind: "record-not-found" },
      }),
    },
    authorizePhase: async () => ({ kind: "denied" }),
  };
}

describe("DevSquad ADO phase step", () => {
  it("does not dispatch when retained history is already pending", async () => {
    const recoverPhase = vi.fn<
      NonNullable<Parameters<typeof runDevSquadAdoPhaseStep>[1]["recoverPhase"]>
    >(async () => ({
      state: "pending" as const,
      reason: "attempt-consumed" as const,
      intent: "intent",
      knownRevision: 7,
      reservationRevision: 6,
    }));
    const runPhase = vi.fn<
      NonNullable<Parameters<typeof runDevSquadAdoPhaseStep>[1]["runPhase"]>
    >(async () => ({
      state: "completed" as const,
      reason: "recorded" as const,
      intent: "intent",
      knownRevision: 8,
      reservationRevision: 6,
      terminalRevision: 7,
      receiptDigest: Buffer.alloc(32, 23).toString("base64url"),
    }));
    const result = await runDevSquadAdoPhaseStep(request(), {
      phase: phaseDependencies(),
      recoverPhase,
      runPhase,
    });
    expect(result).toMatchObject({
      state: "unchanged",
      phase: { state: "pending", reason: "attempt-consumed" },
    });
    expect(runPhase).not.toHaveBeenCalled();
  });

  it("dispatches exactly one selected occurrence after unreserved recovery", async () => {
    const recoverPhase = vi.fn<
      NonNullable<Parameters<typeof runDevSquadAdoPhaseStep>[1]["recoverPhase"]>
    >(async () => ({
      state: "unreserved" as const,
      reason: "unreserved" as const,
      intent: "intent",
      knownRevision: 5,
    }));
    const runPhase = vi.fn<
      NonNullable<Parameters<typeof runDevSquadAdoPhaseStep>[1]["runPhase"]>
    >(async () => ({
      state: "completed" as const,
      reason: "recorded" as const,
      intent: "intent",
      knownRevision: 7,
      reservationRevision: 6,
      terminalRevision: 7,
      receiptDigest: Buffer.alloc(32, 24).toString("base64url"),
    }));
    const result = await runDevSquadAdoPhaseStep(request(), {
      phase: phaseDependencies(),
      recoverPhase,
      runPhase,
    });
    expect(result).toMatchObject({
      state: "advanced",
      phase: { state: "completed", reason: "recorded" },
    });
    expect(runPhase).toHaveBeenCalledOnce();
  });

  it("forwards the selected timeout and signal to recovery", async () => {
    const signal = new AbortController().signal;
    const recoverPhase = vi.fn<
      NonNullable<Parameters<typeof runDevSquadAdoPhaseStep>[1]["recoverPhase"]>
    >(async () => ({
      state: "blocked" as const,
      reason: "state-conflict" as const,
      intent: "intent",
      knownRevision: 5,
    }));
    const runPhase = vi.fn<
      NonNullable<Parameters<typeof runDevSquadAdoPhaseStep>[1]["runPhase"]>
    >(async () => ({
      state: "completed" as const,
      reason: "recorded" as const,
      intent: "intent",
      knownRevision: 7,
      reservationRevision: 6,
      terminalRevision: 7,
      receiptDigest: Buffer.alloc(32, 24).toString("base64url"),
    }));
    const input = { ...request(), timeoutMs: 4567, signal };
    await runDevSquadAdoPhaseStep(input, {
      phase: phaseDependencies(),
      recoverPhase,
      runPhase,
    });
    expect(recoverPhase).toHaveBeenCalledOnce();
    expect(recoverPhase.mock.calls[0]?.[1]).toMatchObject({
      timeoutMs: 4567,
      signal,
    });
    expect(runPhase).not.toHaveBeenCalled();
  });
});
