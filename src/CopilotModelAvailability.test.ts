import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeCopilotModelAvailability } from "./CopilotModelAvailability.js";
import { inspectWorkspaceModelAvailability } from "./OrchestrationWorkspaceHost.js";
import type { WorkspaceConfiguration } from "./OrchestrationWorkspaceContract.js";

const fakeAcp = `
const fs = require("node:fs");
const [mode, logFile, pidFile] = process.argv.slice(2);
fs.writeFileSync(pidFile, String(process.pid));
if (mode === "tree") {
  const grandchild = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(pidFile + ".grandchild", String(grandchild.pid));
}
process.stderr.write("token ghp_fakeSecretValue0000000000000000000000\\n");
if (mode === "exit") process.exit(3);
let buffer = "";
const reply = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    fs.appendFileSync(logFile, message.method + "\\n");
    if (mode === "hang") continue;
    if (message.method === "initialize")
      reply({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
    else if (message.method === "session/new") {
      if (mode === "auth-error")
        reply({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "auth failed token ghp_fakeSecretValue0000000000000000000000" } });
      else if (mode === "malformed")
        reply({ jsonrpc: "2.0", id: message.id, result: { models: "none" } });
      else if (mode === "null-envelope") reply(null);
      else if (mode === "array-envelope") reply([]);
      else if (mode === "primitive-envelope") reply("synthetic-secret-error");
      else {
        process.stdout.write("not json noise\\n");
        reply({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s", models: { currentModelId: "gpt-x", availableModels: [{ modelId: "auto", name: "Auto" }, { modelId: "gpt-x", name: "X" }] } } });
      }
    }
  }
});
setInterval(() => {}, 1000);
`;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    fs.rmSync(folder, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function probe(mode: string, modelIds: string[], timeoutMs = 10_000) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fake-acp-"));
  folders.push(directory);
  const script = path.join(directory, "fake-acp.cjs");
  const log = path.join(directory, "methods.log");
  const pidFile = path.join(directory, "pid");
  fs.writeFileSync(script, fakeAcp);
  const report = await probeCopilotModelAvailability({
    modelIds,
    signal: AbortSignal.timeout(20_000),
    command: process.execPath,
    args: [script, mode, log, pidFile],
    timeoutMs,
  });
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  const grandchildFile = `${pidFile}.grandchild`;
  const grandchild = fs.existsSync(grandchildFile)
    ? Number(fs.readFileSync(grandchildFile, "utf8"))
    : undefined;
  const methods = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
    : [];
  return { report, pid, grandchild, methods };
}

describe("probeCopilotModelAvailability", () => {
  it("lists models with initialize and session/new only and kills the owned process", async () => {
    const { report, pid, methods } = await probe("list", [
      "gpt-x",
      "fusion",
      "retired-model",
      "gpt-x",
    ]);
    expect(report).toEqual({
      cause: "listed",
      listedCount: 2,
      models: [
        { modelId: "gpt-x", status: "available" },
        { modelId: "fusion", status: "available" },
        { modelId: "retired-model", status: "unavailable" },
      ],
    });
    expect(methods).toEqual(["initialize", "session/new"]);
    expect(alive(pid)).toBe(false);
  });

  it("terminates the owned process tree including a grandchild", async () => {
    const { report, pid, grandchild } = await probe("tree", ["gpt-x"]);
    try {
      expect(report.cause).toBe("listed");
      expect(grandchild).toBeTypeOf("number");
      expect(alive(pid)).toBe(false);
      expect(alive(grandchild!)).toBe(false);
    } finally {
      for (const owned of [pid, grandchild])
        if (owned !== undefined && alive(owned))
          try {
            process.kill(owned, "SIGKILL");
          } catch {
            // Already exited.
          }
    }
  });

  it.each([
    ["auth-error", "rpc-error"],
    ["malformed", "malformed-response"],
    ["null-envelope", "malformed-response"],
    ["array-envelope", "malformed-response"],
    ["primitive-envelope", "malformed-response"],
    ["exit", "exited"],
  ])("reports %s as unknown without copying output", async (mode, cause) => {
    const { report, pid, methods } = await probe(mode, ["gpt-x"]);
    expect(report).toEqual({
      cause,
      listedCount: 0,
      models: [{ modelId: "gpt-x", status: "unknown" }],
    });
    expect(JSON.stringify(report)).not.toContain("ghp_");
    expect(JSON.stringify(report)).not.toContain("synthetic-secret");
    expect(methods).not.toContain("session/prompt");
    expect(alive(pid)).toBe(false);
  });

  it("times out as unknown and terminates the hung process", async () => {
    const { report, pid, methods } = await probe("hang", ["gpt-x"], 1_000);
    expect(report.cause).toBe("timeout");
    expect(report.models).toEqual([{ modelId: "gpt-x", status: "unknown" }]);
    expect(methods).toEqual(["initialize"]);
    expect(alive(pid)).toBe(false);
  });

  it("reports a missing executable as unknown", async () => {
    const report = await probeCopilotModelAvailability({
      modelIds: ["gpt-x"],
      signal: AbortSignal.timeout(10_000),
      command: path.join(os.tmpdir(), "missing-copilot-fixture-executable"),
    });
    expect(report).toMatchObject({
      cause: "launch-failed",
      models: [{ modelId: "gpt-x", status: "unknown" }],
    });
  });
});

describe("inspectWorkspaceModelAvailability", () => {
  const configuration = (command: string) =>
    ({
      runtime: {
        command,
        model: "default",
        phaseDefinitions: [
          { stage: "specify", model: { id: "auto", family: "auto" } },
          { stage: "plan", model: { id: "gpt-x", family: "gpt" } },
          { stage: "review", model: { id: "retired-model", family: "x" } },
        ],
      },
    }) as unknown as WorkspaceConfiguration;
  const fakeProbe = async () => ({
    cause: "listed" as const,
    listedCount: 2,
    models: [
      { modelId: "auto", status: "available" as const },
      { modelId: "gpt-x", status: "available" as const },
      { modelId: "retired-model", status: "unavailable" as const },
    ],
  });

  it("maps the listing onto each phase model", async () => {
    await expect(
      inspectWorkspaceModelAvailability(
        configuration("copilot"),
        true,
        fakeProbe,
      ),
    ).resolves.toEqual({
      cause: "listed",
      listedCount: 2,
      policyCoverage: "unverified",
      models: [
        { stage: "specify", modelId: "auto", status: "available" },
        { stage: "plan", modelId: "gpt-x", status: "available" },
        { stage: "review", modelId: "retired-model", status: "unavailable" },
      ],
    });
  });

  it("does not launch a probe without configured phase models", async () => {
    let called = false;
    const result = await inspectWorkspaceModelAvailability(
      {
        runtime: { command: "copilot", phaseDefinitions: [] },
      } as unknown as WorkspaceConfiguration,
      true,
      async () => {
        called = true;
        return fakeProbe();
      },
    );
    expect(called).toBe(false);
    expect(result).toMatchObject({ cause: "not-requested", models: [] });
  });

  it.each([
    [false, "copilot", "not-requested"],
    [true, "other-cli", "unsupported-command"],
  ] as const)(
    "does not probe when live=%s and command=%s",
    async (live, command, cause) => {
      let called = false;
      const result = await inspectWorkspaceModelAvailability(
        configuration(command),
        live,
        async () => {
          called = true;
          return fakeProbe();
        },
      );
      expect(called).toBe(false);
      expect(result.cause).toBe(cause);
      expect(result.models.every((model) => model.status === "unknown")).toBe(
        true,
      );
    },
  );

  it("reports an unexpected probe failure as unknown", async () => {
    const result = await inspectWorkspaceModelAvailability(
      configuration("copilot"),
      true,
      async () => {
        throw new Error("spawn failure with ghp_fakeSecretValue");
      },
    );
    expect(result.cause).toBe("launch-failed");
    expect(JSON.stringify(result)).not.toContain("ghp_");
  });
});
