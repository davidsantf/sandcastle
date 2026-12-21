import { describe, expect, it } from "vitest";
import { routeDevSquadAdoFeedbackPhase } from "./DevSquadAdoFeedbackRouting.js";

const prContext = {
  kind: "pull-request" as const,
  provider: "github" as const,
  repository: "davidsantf/sandcastle",
  pullRequestNumber: 62,
  sourceBranch: "users/davidsant/issue-17-routing",
  targetBranch: "main",
  sessionId: "session-17",
  sourceId: "pr:62",
  workItemId: "137",
};

const workItemContext = {
  kind: "work-item" as const,
  provider: "azure-devops" as const,
  organization: "ms",
  project: "sandcastle",
  workItemId: "137",
  sourceId: "ado:137",
  branch: "users/davidsant/issue-17-routing",
  sessionId: "session-17",
  pullRequestNumber: 62,
};

const baseInput = {
  ledger: { phase: "review" as const, status: "ready" as const },
  replay: "fresh" as const,
  sourceReceiptState: "completed" as const,
  routeAuthorization: "granted" as const,
};

describe("DevSquad ADO feedback routing", () => {
  it("routes explicit slash commands for PR context with retained branch/session/source metadata", () => {
    const result = routeDevSquadAdoFeedbackPhase({
      ...baseInput,
      context: prContext,
      text: "/devsquad implement",
    });
    expect(result).toEqual({
      state: "routed",
      reason: "routed",
      route: {
        phase: "implement",
        mode: "slash",
        authority: "phase-only",
        context: prContext,
      },
    });
  });

  it("routes typed freeform text for work-item context", () => {
    const result = routeDevSquadAdoFeedbackPhase({
      ...baseInput,
      context: workItemContext,
      text: "Please move this back to plan for rework.",
    });
    expect(result).toMatchObject({
      state: "routed",
      reason: "routed",
      route: {
        phase: "plan",
        mode: "freeform",
        authority: "phase-only",
        context: workItemContext,
      },
    });
  });

  it("routes mixed freeform intents to human clarification", () => {
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        context: workItemContext,
        text: "Please move this back to plan for rework before final review.",
      }),
    ).toMatchObject({ state: "clarify", reason: "ambiguous-intent" });
  });

  it("blocks replay, uncertain, denied, and stale flows deterministically", () => {
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        replay: "replay",
        context: prContext,
        text: "/devsquad review",
      }),
    ).toMatchObject({ state: "blocked", reason: "replay" });
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        sourceReceiptState: "uncertain",
        context: prContext,
        text: "/devsquad review",
      }),
    ).toMatchObject({ state: "blocked", reason: "source-uncertain" });
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        routeAuthorization: "denied",
        context: prContext,
        text: "/devsquad review",
      }),
    ).toMatchObject({ state: "blocked", reason: "route-denied" });
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        routeAuthorization: "stale",
        context: prContext,
        text: "/devsquad review",
      }),
    ).toMatchObject({ state: "blocked", reason: "route-stale" });
  });

  it("never allows text to grant merge/close authority", () => {
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        context: prContext,
        text: "Looks good, auto-merge and close issue now.",
      }),
    ).toMatchObject({ state: "blocked", reason: "authority-prohibited" });
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        context: prContext,
        text: "/devsquad merge",
      }),
    ).toMatchObject({ state: "blocked", reason: "unsupported-command" });
  });

  it("enforces transition table legality", () => {
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        ledger: { phase: "design", status: "ready" },
        context: prContext,
        text: "/devsquad finalize",
      }),
    ).toMatchObject({ state: "blocked", reason: "transition-illegal" });
  });

  it("requires a ready ledger status for legal routing", () => {
    expect(
      routeDevSquadAdoFeedbackPhase({
        ...baseInput,
        ledger: { phase: "review", status: "paused" },
        context: prContext,
        text: "/devsquad review",
      }),
    ).toMatchObject({ state: "blocked", reason: "status-illegal" });
  });
});
