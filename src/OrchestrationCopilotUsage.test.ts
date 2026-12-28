import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, it } from "vitest";
import {
  parseCopilotIssueUsage,
  parseCopilotModelObservation,
  createCopilotUsageCollector,
} from "./OrchestrationCopilotUsage.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { vi } from "vitest";
import type { OrchestrationWorkerRequest } from "./MultiProjectProtocol.js";

const sessionId = randomUUID();
const repositoryRoot = process.cwd();
const cwd = path.join(repositoryRoot, ".sandcastle", "worktrees", "issue-306");
const binding = {
  sessionId,
  repositoryRoot,
  branch: "issue/306",
  model: "cloud-model",
};
const prompt = "Exact dispatched worker prompt\nInvocation: newest";
const modelBinding = { ...binding, prompt, model: "auto" };
const transcript = (
  patch: Record<string, unknown> = {},
  model: { selectedModel?: unknown } = { selectedModel: binding.model },
) =>
  [
    {
      type: "session.start",
      data: {
        sessionId,
        ...model,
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
    selectedModel: binding.model,
    totalNanoAiu: 30_206_480_000,
    diagnostic:
      "Copilot session credit limit exhausted (30.20648 AI credits used)",
  });
});
it.each([
  ["auto", "auto"],
  ["auto", "fusion"],
  ["auto", "resolved-model"],
  ["fusion", "auto"],
  ["fusion", "fusion"],
  ["fusion", "resolved-model"],
])(
  "accounts for an %s request with recorded model %s",
  (model, selectedModel) => {
    expect(
      parseCopilotIssueUsage(transcript({}, { selectedModel }), {
        ...binding,
        model,
      }),
    ).toMatchObject({
      state: "complete",
      totalNanoAiu: 30_206_480_000,
      selectedModel,
    });
  },
);
it.each([
  {},
  { selectedModel: "" },
  { selectedModel: "not a model" },
  { selectedModel: 42 },
])("rejects absent or invalid Auto model evidence: %j", (start) => {
  expect(() =>
    parseCopilotIssueUsage(transcript({}, start), {
      ...binding,
      model: "auto",
    }),
  ).toThrow();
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

function observedTranscript(
  models: string[],
  counts: Record<string, number>,
  alias = "auto",
  interactionType = "conversation-agent",
) {
  const [start, , end] = transcript(
    { aiCreditsStatus: "partial" },
    { selectedModel: alias },
  ).split("\n");
  const shutdown = JSON.parse(end!);
  shutdown.data.currentModel = models.at(-1);
  shutdown.data.modelMetrics = Object.fromEntries(
    Object.entries(counts).map(([id, count]) => [id, { requests: { count } }]),
  );
  return [
    start,
    JSON.stringify({ type: "user.message", data: { content: prompt } }),
    ...models.flatMap((model, index) => [
      JSON.stringify({
        type: "assistant.message",
        data: { model, apiCallId: `call-${index}` },
      }),
      JSON.stringify({
        type: "session.usage_record",
        data: {
          apiCallIdFromUsageId: `call-${index}`,
          usage: { model, interactionType },
        },
      }),
    ]),
    JSON.stringify(shutdown),
  ].join("\n");
}

it.each(["auto", "fusion"])(
  "derives %s families from concrete usage even without complete billing",
  (alias) => {
    const models = ["claude-opus-5.5", "claude-sonnet-5"];
    const content = observedTranscript(
      models,
      { [models[0]!]: 1, [models[1]!]: 1 },
      alias,
    );
    expect(
      parseCopilotModelObservation(content, { ...modelBinding, model: alias }),
    ).toMatchObject({ models, family: "claude", sessionId });
    expect(() =>
      parseCopilotIssueUsage(content, { ...binding, model: alias }),
    ).toThrow();
  },
);

it("does not infer diversity from different configured models", () => {
  const model = "claude-opus-5.5";
  const implemented = parseCopilotModelObservation(
    observedTranscript([model], { [model]: 1 }, model),
    { ...modelBinding, model },
  );
  const reviewed = parseCopilotModelObservation(
    observedTranscript([model], { [model]: 1 }),
    modelBinding,
  );
  expect([implemented.family, reviewed.family]).toEqual(["claude", "claude"]);
});

it("does not attribute auxiliary-only usage to the phase", () => {
  const model = "claude-opus-5.5";
  const content = observedTranscript(
    [model],
    { [model]: 1 },
    "auto",
    "auxiliary",
  );
  expect(parseCopilotModelObservation(content, modelBinding)).toMatchObject({
    models: [model],
    family: "unknown",
  });
});

it("correlates nested usage call IDs and rejects conflicting outer IDs", () => {
  const model = "gpt-6-luna";
  const nested = observedTranscript([model], { [model]: 1 }).replace(
    '"apiCallIdFromUsageId":"call-0","usage":{',
    '"usage":{"apiCallId":"call-0",',
  );
  expect(parseCopilotModelObservation(nested, modelBinding).family).toBe("gpt");
  expect(
    parseCopilotModelObservation(
      nested.replace(
        '"usage":{"apiCallId"',
        '"apiCallIdFromUsageId":"wrong","usage":{"apiCallId"',
      ),
      modelBinding,
    ).family,
  ).toBe("unknown");
});

it.each<{ models: string[]; counts: Record<string, number> }>([
  {
    models: ["claude-opus-5.5", "gpt-6-luna"],
    counts: { "claude-opus-5.5": 1, "gpt-6-luna": 1 },
  },
  { models: ["gpt-6-luna"], counts: { "gpt-6-luna": 2 } },
  { models: ["fusion"], counts: { fusion: 1 } },
  { models: ["unmapped-route"], counts: { "unmapped-route": 1 } },
  { models: [], counts: {} },
])(
  "leaves ambiguous or missing observations unknown: $models",
  ({ models, counts }) => {
    expect(
      parseCopilotModelObservation(observedTranscript(models, counts), {
        ...modelBinding,
      }).family,
    ).toBe("unknown");
  },
);

it("rejects mismatched model evidence even when usage and shutdown agree", () => {
  const content = observedTranscript(["gpt-6-luna"], { "gpt-6-luna": 1 });
  expect(() =>
    parseCopilotModelObservation(content, {
      ...modelBinding,
      sessionId: randomUUID(),
    }),
  ).toThrow("session binding");
});

it("keeps an unrelated assistant call or contradictory shutdown model unknown", () => {
  const model = "gpt-6-luna";
  const content = observedTranscript([model], { [model]: 1 });
  const lines = content.split("\n");
  lines.splice(
    2,
    0,
    JSON.stringify({
      type: "assistant.message",
      data: { apiCallId: "unaccounted", model: "claude-opus-5.5" },
    }),
  );
  expect(
    parseCopilotModelObservation(lines.join("\n"), modelBinding).family,
  ).toBe("unknown");
  expect(
    parseCopilotModelObservation(
      content.replace(
        '"currentModel":"gpt-6-luna"',
        '"currentModel":"claude-opus-5.5"',
      ),
      modelBinding,
    ).family,
  ).toBe("unknown");
});

it("does not let a failing optional model observer affect complete billing", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "model-observer-"));
  const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    const session = path.join(home, ".copilot", "session-state", sessionId);
    mkdirSync(session, { recursive: true });
    writeFileSync(path.join(session, "events.jsonl"), transcript());
    const request = {
      project: { repositoryRoot },
      task: { branch: binding.branch },
    } as OrchestrationWorkerRequest;
    const observe = vi.fn(() => {
      throw new Error("optional store unavailable");
    });
    const collector = createCopilotUsageCollector(request, binding.model, {
      prompt,
      observe,
    });
    await expect(collector.finish({ sessionId })).resolves.toMatchObject({
      state: "complete",
    });
    expect(observe).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    homedir.mockRestore();
    rmSync(home, { recursive: true });
  }
});
