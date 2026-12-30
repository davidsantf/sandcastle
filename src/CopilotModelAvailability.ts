import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { isCopilotAutoModel } from "./CopilotModelRouting.js";

export type CopilotModelAvailabilityStatus =
  | "available"
  | "unavailable"
  | "unknown";
/** Fixed causes only; CLI output, stderr and error text are never copied. */
export type CopilotModelListingCause =
  | "listed"
  | "not-requested"
  | "unsupported-command"
  | "launch-failed"
  | "exited"
  | "timeout"
  | "rpc-error"
  | "malformed-response";
export interface CopilotModelAvailabilityReport {
  cause: CopilotModelListingCause;
  listedCount: number;
  models: { modelId: string; status: CopilotModelAvailabilityStatus }[];
}
export interface CopilotModelProbeOptions {
  modelIds: string[];
  signal: AbortSignal;
  command?: string;
  /** Replaces the default ACP arguments; used by deterministic fake runtimes. */
  args?: string[];
  timeoutMs?: number;
}

const maxOutputBytes = 1_048_576;
const sessionSchema = z.object({
  models: z.object({
    availableModels: z
      .array(z.object({ modelId: z.string().min(1).max(200) }))
      .max(1000),
  }),
});
// `copilot help config`: "The CLI and SDK accept `fusion` as the model name;
// stored model IDs remain `auto`."
const listedId = (modelId: string) =>
  isCopilotAutoModel(modelId) ? "auto" : modelId;

export const unknownModelAvailability = (
  modelIds: string[],
  cause: Exclude<CopilotModelListingCause, "listed">,
): CopilotModelAvailabilityReport => ({
  cause,
  listedCount: 0,
  models: [...new Set(modelIds)].map((modelId) => ({
    modelId,
    status: "unknown",
  })),
});

/**
 * Lists the current account's models through the installed CLI's Agent Client
 * Protocol mode. Only `initialize` and `session/new` are sent: no prompt is
 * submitted, so no model turn is requested. Whether the listing reflects every
 * organization policy is not established by this probe.
 */
export async function probeCopilotModelAvailability(
  options: CopilotModelProbeOptions,
): Promise<CopilotModelAvailabilityReport> {
  options.signal.throwIfAborted();
  const modelIds = [...new Set(options.modelIds)];
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-model-probe-"));
  let child: ChildProcess | undefined;
  try {
    const listed = await new Promise<
      string[] | Exclude<CopilotModelListingCause, "listed">
    >((resolve) => {
      let settled = false;
      const timer = setTimeout(
        () => finish("timeout"),
        options.timeoutMs ?? 30_000,
      );
      const onAbort = () => finish("timeout");
      function finish(
        value: string[] | Exclude<CopilotModelListingCause, "listed">,
      ) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        resolve(value);
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
      try {
        child = spawn(
          options.command ?? "copilot",
          options.args ?? [
            "--acp",
            "--no-auto-update",
            "--disable-builtin-mcps",
            "--no-custom-instructions",
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "ignore"],
            windowsHide: true,
            detached: process.platform !== "win32",
          },
        );
      } catch {
        return finish("launch-failed");
      }
      const owned = child;
      const send = (id: number, method: string, params: unknown) =>
        owned.stdin!.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        );
      owned.once("error", () => finish("launch-failed"));
      owned.once("exit", () => finish("exited"));
      owned.stdin!.on("error", () => finish("exited"));
      let buffer = "";
      let received = 0;
      owned.stdout!.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > maxOutputBytes) return finish("malformed-response");
        buffer += chunk.toString("utf8");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          let message: { id?: unknown; result?: unknown; error?: unknown };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (
            message === null ||
            typeof message !== "object" ||
            Array.isArray(message)
          )
            return finish("malformed-response");
          if (message.id === 1) {
            if (message.error !== undefined) return finish("rpc-error");
            send(2, "session/new", { cwd, mcpServers: [] });
          } else if (message.id === 2) {
            if (message.error !== undefined) return finish("rpc-error");
            const parsed = sessionSchema.safeParse(message.result);
            return finish(
              parsed.success
                ? parsed.data.models.availableModels.map(
                    (model) => model.modelId,
                  )
                : "malformed-response",
            );
          }
        }
      });
      send(1, "initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
    });
    if (typeof listed === "string")
      return unknownModelAvailability(modelIds, listed);
    const available = new Set(listed);
    return {
      cause: "listed",
      listedCount: available.size,
      models: modelIds.map((modelId) => ({
        modelId,
        status: available.has(listedId(modelId)) ? "available" : "unavailable",
      })),
    };
  } finally {
    if (child) await terminateOwnedTree(child);
    try {
      fs.rmSync(cwd, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    } catch {
      // A lingering handle must not turn a completed listing into a failure.
    }
  }
}

const running = (child: ChildProcess) =>
  child.exitCode === null && child.signalCode === null;

/** Kills only the probe's own process (and its descendants) by explicit PID. */
async function terminateOwnedTree(child: ChildProcess) {
  const pid = child.pid;
  const exited = new Promise<void>((resolve) => {
    if (!running(child)) resolve();
    else child.once("exit", () => resolve());
  });
  const waitForExit = async (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
  };
  if (pid !== undefined && process.platform !== "win32") {
    // Signal the detached group even if its leader already exited, so its
    // MCP or plugin children cannot outlive the probe.
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Group already gone.
    }
    await waitForExit(2_000);
  }
  for (
    let attempt = 0;
    pid !== undefined && process.platform === "win32" && attempt < 3;
    attempt++
  ) {
    if (!running(child)) break;
    await new Promise<void>((resolve) =>
      execFile(
        path.join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "taskkill.exe",
        ),
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 15_000 },
        () => resolve(),
      ),
    );
    await waitForExit(2_000);
  }
  if (running(child)) {
    child.kill("SIGKILL");
    await waitForExit(5_000);
  }
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.unref();
}
