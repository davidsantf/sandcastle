import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, it } from "vitest";
import { parseCopilotIssueUsage } from "./OrchestrationCopilotUsage.js";

const sessionId = randomUUID();
const repositoryRoot = process.cwd();
const cwd = path.join(
  repositoryRoot,
  ".sandcastle",
  "worktrees",
  "owned-branch",
);
const binding = {
  sessionId,
  repositoryRoot,
  branch: "issue/306",
  model: "cloud-model",
};
const transcript = (patch: Record<string, unknown> = {}) =>
  [
    {
      type: "session.start",
      data: {
        sessionId,
        selectedModel: binding.model,
        context: { cwd, gitRoot: cwd, branch: binding.branch },
      },
    },
    { type: "session.warning", data: { warningType: "session_limits" } },
    {
      type: "session.shutdown",
      data: {
        accountingSnapshot: {
          aiCreditsStatus: "complete",
          totalNanoAiu: 30_206_480_000,
          ...patch,
        },
      },
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");

it("retains complete native AI-credit usage and the first actionable session-limit cause", () => {
  expect(parseCopilotIssueUsage(transcript(), binding)).toMatchObject({
    state: "complete",
    sessionId,
    totalNanoAiu: 30_206_480_000,
    diagnostic:
      "Copilot session credit limit exhausted (30.20648 AI credits used)",
  });
});
it("rejects partial, absent, malformed, mixed and wrong-session/model/worktree evidence", () => {
  for (const content of [
    transcript({ aiCreditsStatus: "partial" }),
    transcript({ totalNanoAiu: undefined }),
    transcript() + "\n{",
    transcript() + "\n" + transcript(),
    transcript().split("\n").slice(0, -1).join("\n"),
  ])
    expect(() => parseCopilotIssueUsage(content, binding)).toThrow();
  for (const patch of [
    { sessionId: randomUUID() },
    { model: "other-model" },
    { branch: "other-branch" },
    { repositoryRoot: path.join(repositoryRoot, "foreign") },
  ])
    expect(() =>
      parseCopilotIssueUsage(transcript(), { ...binding, ...patch }),
    ).toThrow();
});
