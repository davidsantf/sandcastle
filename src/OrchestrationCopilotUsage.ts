import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  copilotModelIdSchema,
  isCopilotAutoModel,
  matchesCopilotSelectedModel,
} from "./CopilotModelRouting.js";
import type { AgentStreamEvent } from "./AgentStreamEmitter.js";
import type { OrchestrationWorkerRequest } from "./MultiProjectProtocol.js";
import {
  issueUsageSchema,
  type IssueUsage,
} from "./OrchestrationIssueLimits.js";

const sessionIdSchema = z.string().uuid();
const eventSchema = z.object({
  type: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});

type SessionBinding = {
  sessionId: string;
  branch: string;
  repositoryRoot: string;
  model: string;
};

function parseBoundSession(content: string, binding: SessionBinding) {
  const events = content
    .trim()
    .split(/\r?\n/)
    .map((line) => eventSchema.parse(JSON.parse(line)));
  const first = events[0];
  const last = events.at(-1);
  const start = z
    .object({
      sessionId: z.string(),
      selectedModel: copilotModelIdSchema,
      context: z.object({
        cwd: z.string(),
        gitRoot: z.string(),
        branch: z.string(),
      }),
    })
    .parse(first?.data);
  const relative = path.relative(binding.repositoryRoot, start.context.cwd);
  if (
    first?.type !== "session.start" ||
    last?.type !== "session.shutdown" ||
    events.filter((event) => event.type === "session.start").length !== 1 ||
    events.filter((event) => event.type === "session.shutdown").length !== 1 ||
    start.sessionId !== binding.sessionId ||
    start.context.branch !== binding.branch ||
    path.resolve(start.context.gitRoot) !== path.resolve(start.context.cwd) ||
    !relative.startsWith(`.sandcastle${path.sep}worktrees${path.sep}`) ||
    !matchesCopilotSelectedModel(binding.model, start.selectedModel)
  )
    throw new Error(
      "Copilot usage session binding is missing, mixed or incomplete",
    );
  return { events, start, shutdown: last.data };
}

/** Parse only a complete, exact CLI session; never infer zero from absent billing. */
export function parseCopilotIssueUsage(
  content: string,
  binding: SessionBinding,
): IssueUsage {
  return parseIssueUsage(content, binding, parseBoundSession(content, binding));
}

function parseIssueUsage(
  content: string,
  binding: SessionBinding,
  { events, start, shutdown }: ReturnType<typeof parseBoundSession>,
): IssueUsage {
  const accounting = z
    .object({
      aiCreditsStatus: z.literal("complete"),
      totalNanoAiu: z.number().int().nonnegative().safe(),
    })
    .parse(shutdown?.accountingSnapshot);
  return issueUsageSchema.parse({
    state: "complete",
    sessionId: binding.sessionId,
    sessionDigest: createHash("sha256").update(content).digest("hex"),
    selectedModel: start.selectedModel,
    totalNanoAiu: accounting.totalNanoAiu,
    ...(events.some(
      (event) =>
        event.type === "session.warning" &&
        event.data?.warningType === "session_limits",
    )
      ? {
          diagnostic: `Copilot session credit limit exhausted (${accounting.totalNanoAiu / 1e9} AI credits used)`,
        }
      : {}),
  });
}

export const copilotModelObservationSchema = z.strictObject({
  source: z.literal("copilot-session-usage"),
  sessionId: sessionIdSchema,
  sessionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  models: z.array(copilotModelIdSchema).max(100),
  family: z.enum(["claude", "gpt", "unknown"]),
  diagnostic: z.string().optional(),
});

export type CopilotModelObservation = z.infer<
  typeof copilotModelObservationSchema
>;

const inferenceModelSchema = z.object({
  apiCallId: z.string().min(1).optional(),
  model: copilotModelIdSchema,
  interactionType: z.string(),
});
const assistantCallSchema = z.object({
  model: copilotModelIdSchema,
  apiCallId: z.string().min(1),
});
const modelMetricsSchema = z.record(
  copilotModelIdSchema,
  z.object({
    requests: z.object({ count: z.number().int().nonnegative() }),
  }),
);

function modelFamily(model: string) {
  if (/^claude-(haiku|sonnet|opus)-\d+(?:[.-]\d+)*(?:-\d{8})?$/.test(model))
    return "claude";
  if (/^gpt-\d+(?:\.\d+)*(?:-[a-z0-9]+)*$/.test(model)) return "gpt";
  return "unknown";
}

function observeModels(
  content: string,
  binding: SessionBinding & { prompt: string },
  { events, start, shutdown }: ReturnType<typeof parseBoundSession>,
): CopilotModelObservation {
  const normalizePrompt = (prompt: string) =>
    prompt.replace(/\r\n/g, "\n").trimEnd();
  const expectedTree = path.join(
    binding.repositoryRoot,
    ".sandcastle",
    "worktrees",
    binding.branch.replaceAll("/", "-"),
  );
  const messages = events.filter((event) => event.type === "user.message");
  const prompt = messages[0]?.data?.content;
  if (
    path.relative(expectedTree, start.context.cwd) !== "" ||
    messages.length !== 1 ||
    typeof prompt !== "string" ||
    normalizePrompt(prompt) !== normalizePrompt(binding.prompt)
  )
    return {
      source: "copilot-session-usage",
      sessionId: binding.sessionId,
      sessionDigest: createHash("sha256").update(content).digest("hex"),
      models: [],
      family: "unknown",
      diagnostic:
        "Copilot model evidence is not bound to the exact worktree and dispatched prompt",
    };
  const counts = new Map<string, number>();
  const calls = new Map<string, z.infer<typeof inferenceModelSchema>>();
  let incomplete = false;
  for (const event of events) {
    if (event.type === "session.resume") incomplete = true;
    if (event.type !== "session.usage_record") continue;
    const parsed = inferenceModelSchema.safeParse(event.data?.usage);
    const outerId = event.data?.apiCallIdFromUsageId;
    const nestedId = parsed.success ? parsed.data.apiCallId : undefined;
    const callId = nestedId ?? outerId;
    if (
      !parsed.success ||
      isCopilotAutoModel(parsed.data.model) ||
      typeof callId !== "string" ||
      !callId ||
      (outerId !== undefined && outerId !== callId) ||
      calls.has(callId)
    ) {
      incomplete = true;
      continue;
    }
    const id = parsed.data.model;
    calls.set(callId, parsed.data);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  let conversation = false;
  for (const event of events) {
    if (event.type !== "assistant.message") continue;
    const call = assistantCallSchema.safeParse(event.data);
    const used = call.success ? calls.get(call.data.apiCallId) : undefined;
    if (!call.success || used?.model !== call.data.model) incomplete = true;
    else if (used.interactionType === "conversation-agent") conversation = true;
  }
  const current = copilotModelIdSchema.safeParse(shutdown?.currentModel);
  if (
    current.success &&
    !isCopilotAutoModel(current.data) &&
    !counts.has(current.data)
  )
    incomplete = true;
  const metrics = modelMetricsSchema.safeParse(shutdown?.modelMetrics);
  // Shutdown totals corroborate usage coverage, not which model ran last.
  const covered =
    !incomplete &&
    conversation &&
    counts.size > 0 &&
    counts.size <= 100 &&
    metrics.success &&
    Object.keys(metrics.data).length === counts.size &&
    Object.entries(metrics.data).every(
      ([id, metric]) => counts.get(id) === metric.requests.count,
    );
  const models = [...counts.keys()].sort().slice(0, 100);
  const families = new Set(models.map(modelFamily));
  const family =
    covered && families.size === 1 ? modelFamily(models[0]!) : "unknown";
  return {
    source: "copilot-session-usage",
    sessionId: binding.sessionId,
    sessionDigest: createHash("sha256").update(content).digest("hex"),
    models,
    family,
    ...(family === "unknown"
      ? {
          diagnostic: covered
            ? "Observed models span multiple or unmapped families"
            : "Exact inference model usage coverage is unavailable",
        }
      : {}),
  };
}

export function parseCopilotModelObservation(
  content: string,
  binding: SessionBinding & { prompt: string },
) {
  return observeModels(content, binding, parseBoundSession(content, binding));
}

export function createCopilotUsageCollector(
  request: OrchestrationWorkerRequest,
  model: string,
  modelEvidence?: {
    prompt: string;
    observe: (observation: CopilotModelObservation) => void;
  },
) {
  const ids = new Set<string>();
  return {
    capture(event: AgentStreamEvent) {
      if (event.type !== "raw") return;
      let raw: unknown;
      try {
        raw = JSON.parse(event.line);
      } catch {
        return;
      }
      const parsed = eventSchema.safeParse(raw);
      if (!parsed.success) return;
      const value = parsed.data;
      const id = sessionIdSchema.safeParse(
        value.type === "session.start"
          ? value.data?.sessionId
          : value.type === "result" &&
              raw &&
              typeof raw === "object" &&
              "sessionId" in raw
            ? raw.sessionId
            : undefined,
      );
      if (id.success) ids.add(id.data);
    },
    async finish(context?: { sessionId?: string }): Promise<IssueUsage> {
      if (
        context?.sessionId &&
        sessionIdSchema.safeParse(context.sessionId).success
      )
        ids.add(context.sessionId);
      if (ids.size !== 1)
        return {
          state: "unknown",
          diagnostic: "Exact Copilot session identity was not captured",
        };
      const sessionId = [...ids][0]!;
      try {
        const filename = path.join(
          os.homedir(),
          ".copilot",
          "session-state",
          sessionId,
          "events.jsonl",
        );
        const retained = await stat(filename);
        if (!retained.isFile() || retained.size > 128_000_000)
          throw new Error("Bounded native session evidence is required");
        const content = await readFile(filename, "utf8");
        const binding = {
          sessionId,
          branch: request.task.branch,
          repositoryRoot: request.project.repositoryRoot,
          model,
        };
        const session = parseBoundSession(content, binding);
        if (modelEvidence) {
          try {
            modelEvidence.observe(
              observeModels(
                content,
                { ...binding, prompt: modelEvidence.prompt },
                session,
              ),
            );
          } catch {
            process.emitWarning(
              "Optional Copilot model observation could not be recorded",
            );
          }
        }
        return parseIssueUsage(content, binding, session);
      } catch {
        return {
          state: "unknown",
          sessionId,
          diagnostic:
            "Copilot session credit evidence is missing, partial or not bound to this worker",
        };
      }
    },
  };
}
