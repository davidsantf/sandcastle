import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  copilotModelIdSchema,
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

/** Parse only a complete, exact CLI session; never infer zero from absent billing. */
export function parseCopilotIssueUsage(
  content: string,
  binding: {
    sessionId: string;
    branch: string;
    repositoryRoot: string;
    model: string;
  },
): IssueUsage {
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
  const accounting = z
    .object({
      aiCreditsStatus: z.literal("complete"),
      totalNanoAiu: z.number().int().nonnegative().safe(),
    })
    .parse(last.data?.accountingSnapshot);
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

export function createCopilotUsageCollector(
  request: OrchestrationWorkerRequest,
  model: string,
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
        return parseCopilotIssueUsage(content, {
          sessionId,
          branch: request.task.branch,
          repositoryRoot: request.project.repositoryRoot,
          model,
        });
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
