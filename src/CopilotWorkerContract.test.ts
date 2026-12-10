import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCopilotWorkerContract } from "./CopilotWorkerContract.js";

const request = () => ({
  execution: "single-use",
  requiredVersion: "1.0.124",
  model: "fixture-model",
  controls: {
    profile: "local-files",
    maxAutopilotContinues: 0,
    timeoutMs: 2000,
    disabledMcpServers: ["fixture-mcp"],
  },
  fileScopes: ["src/value.txt"],
  readOnly: true,
  repositoryEnvironmentDeclared: false,
  workerEnvironment: {
    SystemRoot: "C:\\Windows",
    HOME: "C:\\worker\\private-home",
    TEMP: "C:\\worker\\scratch",
  },
});
afterEach(() => vi.unstubAllEnvs());

describe("inert credential-free Copilot worker contracts", () => {
  it.each([true, false])(
    "reuses bounded provider argv without a runnable executable (read-only: %s)",
    (readOnly) => {
      const contract = buildCopilotWorkerContract({ ...request(), readOnly });
      expect(contract.kind).toBe("contract-only");
      if (contract.kind !== "contract-only")
        throw new Error(contract.diagnostic);
      expect(contract).toMatchObject({
        evidence: "contractOnlyVerified",
        executionReady: false,
        boundaryOfflineVerified: false,
        effectiveAuthentication: "unverified",
        environmentPolicy: {
          inheritHost: false,
          resolveRepositoryEnvironment: false,
          credentials: "absent",
          pathIsolation: "unverified",
        },
        invocation: {
          executable: {
            selection: "owned-absolute-path-required",
            requiredVersion: "1.0.124",
          },
          promptTransport: "stdin",
          timeoutMs: 2000,
          fileScopes: ["src/value.txt"],
        },
      });
      expect(contract.invocation.args).toEqual([
        "--output-format",
        "json",
        "--model",
        "fixture-model",
        "--max-autopilot-continues",
        "0",
        "--available-tools",
        "view",
        "read_file",
        ...(readOnly ? [] : ["apply_patch"]),
        "--deny-tool",
        "shell",
        "--deny-tool",
        "url",
        "--deny-tool",
        "memory",
        "--disable-builtin-mcps",
        "--no-custom-instructions",
        "--no-auto-update",
        "--no-ask-user",
        "--disallow-temp-dir",
        "--sync-session=off",
        ...(readOnly ? ["--deny-tool", "apply_patch"] : []),
        "--disable-mcp-server",
        "fixture-mcp",
      ]);
      expect(contract.invocation).not.toHaveProperty("file");
      expect(contract.invocation).not.toHaveProperty("command");
      expect(contract.requiredEnvironment).toEqual({
        ...request().workerEnvironment,
        COPILOT_ALLOW_ALL: "false",
        COPILOT_ASSISTED_APPROVAL: "false",
        LLMLAB_PYTHON_AUTO_SETUP: "0",
      });
    },
  );
  it("does not read ambient host auth, tool approvals or PATH into contract data", () => {
    const before = buildCopilotWorkerContract(request());
    for (const key of [
      "COPILOT_GITHUB_TOKEN",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "COPILOT_ALLOW_ALL",
      "PATH",
    ])
      vi.stubEnv(key, "synthetic-host-marker");
    const after = buildCopilotWorkerContract(request());
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toContain("synthetic-host-marker");
    expect(after).toMatchObject({
      effectiveAuthentication: "unverified",
      executionReady: false,
    });
  });
  it.each([
    "GH_TOKEN",
    "gh_token",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "AZURE_DEVOPS_EXT_PAT",
    "COPILOT_PROVIDER_API_KEY",
    "SSH_AUTH_SOCK",
    "NODE_OPTIONS",
    "PATH",
    "COPILOT_ALLOW_ALL",
    "copilot_allow_all",
    "COPILOT_ASSISTED_APPROVAL",
    "LLMLAB_PYTHON_AUTO_SETUP",
    "home",
    "Home",
    "systemroot",
    "UNKNOWN",
  ])("rejects unapproved worker key %s without retaining its value", (key) => {
    const value = "C:\\synthetic-secret-marker";
    const result = buildCopilotWorkerContract({
      ...request(),
      workerEnvironment: { ...request().workerEnvironment, [key]: value },
    });
    expect(result).toEqual({
      kind: "blocked",
      diagnostic: "Invalid worker contract input",
    });
    expect(JSON.stringify(result)).not.toContain(value);
    expect(JSON.stringify(result)).not.toContain(key);
  });
  it("rejects repo env declaration even when the explicit worker map is clean", () => {
    expect(
      buildCopilotWorkerContract({
        ...request(),
        repositoryEnvironmentDeclared: true,
      }),
    ).toEqual({
      kind: "blocked",
      diagnostic: "Repository environment declarations are not allowed",
    });
  });
  it("blocks reusable execution instead of treating a fresh contract as reuse proof", () => {
    expect(
      buildCopilotWorkerContract({
        ...request(),
        execution: "reusable",
      }),
    ).toEqual({
      kind: "blocked",
      diagnostic: "Reusable worker contracts are not supported",
    });
  });
  it.each([
    null,
    { ...request(), model: "auto" },
    { ...request(), model: "AUTO" },
    { ...request(), model: "fixture-model\n" },
    { ...request(), requiredVersion: "^1.0.124" },
    { ...request(), credentials: "synthetic-secret-marker" },
    { ...request(), controls: { ...request().controls, timeoutMs: 0 } },
    {
      ...request(),
      controls: { ...request().controls, profile: "unrestricted" },
    },
    { ...request(), workerEnvironment: { HOME: "" } },
    { ...request(), workerEnvironment: { HOME: "relative" } },
    { ...request(), workerEnvironment: { HOME: "C:\\worker\\..\\host" } },
    { ...request(), workerEnvironment: { HOME: "\\\\host\\share" } },
    { ...request(), workerEnvironment: { HOME: "C:\\home\u0000marker" } },
    { ...request(), workerEnvironment: { HOME: "C:\\home:stream" } },
    { ...request(), workerEnvironment: { HOME: 'C:\\home"marker' } },
    { ...request(), fileScopes: [] },
  ])("returns sanitized diagnostics for invalid input %#", (input) => {
    expect(buildCopilotWorkerContract(input)).toEqual({
      kind: "blocked",
      diagnostic: "Invalid worker contract input",
    });
  });
  it.each(["../escape", ".git/config", "C:\\outside", "src/**"])(
    "rejects unsafe scope %s without exposing input",
    (scope) => {
      expect(
        buildCopilotWorkerContract({
          ...request(),
          fileScopes: [scope],
        }),
      ).toEqual({
        kind: "blocked",
        diagnostic: "Worker file scopes must be literal relative paths",
      });
    },
  );
  it("returns detached data, preserves exact requested version and does not invent an executable or financial cap", () => {
    const input = request();
    const contract = buildCopilotWorkerContract(input);
    if (contract.kind !== "contract-only") throw new Error(contract.diagnostic);
    input.fileScopes.push("outside");
    input.workerEnvironment.HOME = "C:\\changed";
    expect(contract.invocation.fileScopes).toEqual(["src/value.txt"]);
    expect(contract.requiredEnvironment.HOME).toBe("C:\\worker\\private-home");
    expect(contract.invocation.args).not.toContain("--max-ai-credits");
    expect(contract.invocation.executable.requiredVersion).toBe("1.0.124");
  });
});
