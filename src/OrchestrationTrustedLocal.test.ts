import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "./run.js";
import type { CopilotModelAvailabilityReport } from "./CopilotModelAvailability.js";
import { parseWorkspaceConfiguration } from "./OrchestrationWorkspaceContract.js";
import { noSandbox } from "./sandboxes/no-sandbox.js";
import {
  createDevsquadOrchestrationWorker,
  type OrchestrationLocalExecutionEvidence,
} from "./MultiProjectWorker.js";
import {
  digest,
  type OrchestrationWorkerRequest,
  type OrchestrationWorkerReceipt,
} from "./MultiProjectProtocol.js";
import {
  createOrchestrationLocalExecutionRecorder,
  createOrchestrationNativeSetup,
} from "./OrchestrationNativeHost.js";
import {
  OrchestrationWorkspaceStore,
  initializeWorkspace,
  updateWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import {
  configuredWorkspacePlanner,
  createWorkspaceNativeTick,
} from "./OrchestrationWorkspaceHost.js";
import { runLocalOrchestrationPass } from "./LocalOrchestrationService.js";
import { createOrchestrationProposalQueue } from "./OrchestrationProposal.js";

vi.mock("./run.js", () => ({ run: vi.fn() }));
const runtimeProbe = vi.hoisted(() => ({
  version: "GitHub Copilot CLI 1.0.106.",
  versions: [] as string[],
  fail: false,
  onVersion: undefined as (() => void) | undefined,
  help: "--agent --model",
}));
vi.mock("node:child_process", () => ({
  execFile: vi.fn(
    (
      _command: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string) => void,
    ) => {
      if (args[0] === "--version") runtimeProbe.onVersion?.();
      callback(
        runtimeProbe.fail ? new Error("sensitive runtime probe error") : null,
        args[0] === "--version"
          ? (runtimeProbe.versions.shift() ?? runtimeProbe.version)
          : runtimeProbe.help,
      );
    },
  ),
}));
const fixtures: { directory: string; store: OrchestrationWorkspaceStore }[] =
  [];
afterEach(() => {
  vi.mocked(run).mockReset();
  runtimeProbe.version = "GitHub Copilot CLI 1.0.106.";
  runtimeProbe.versions = [];
  runtimeProbe.fail = false;
  runtimeProbe.onVersion = undefined;
  runtimeProbe.help = "--agent --model";
  for (const f of fixtures.splice(0)) {
    f.store.close();
    fs.rmSync(f.directory, { recursive: true, force: true });
  }
});
const signal = () => new AbortController().signal;
function fixture(expectedVersion?: string) {
  const directory = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "trusted-local-")),
  );
  const store = new OrchestrationWorkspaceStore(
    path.join(directory, "state.sqlite"),
  );
  fixtures.push({ directory, store });
  initializeWorkspace(store);
  const phaseDefinitions = (
    ["specify", "plan", "decompose", "implement", "review", "fix"] as const
  ).map((stage) => {
    const body = `---\nname: devsquad.${stage}\n---\nHost-installed fixture instructions.\n`;
    const definitionPath = path.join(directory, `${stage}.agent.md`);
    fs.writeFileSync(definitionPath, body);
    return {
      stage,
      agentName: `devsquad.${stage}`,
      definitionPath,
      definitionDigest: createHash("sha256").update(body).digest("hex"),
      model: { id: "fixture-model", family: "fixture-family" },
    };
  });
  const configuration = updateWorkspaceConfiguration(store, 1, (current) => ({
    ...current,
    projects: [
      {
        id: "api",
        repositoryRoot: directory,
        mode: "individual",
        hub: { kind: "github", repository: "fixture/api" },
      },
    ],
    discovery: [
      {
        id: "assigned",
        projectId: "api",
        hub: { kind: "github", repository: "fixture/api" },
        selector: { assignedTo: "owner" },
        pageSize: 10,
        maxPages: 1,
        includeReviewFeedback: false,
        includeDependencies: false,
      },
    ],
    taskTemplates: [
      {
        id: "template",
        projectId: "api",
        title: "Scoped task",
        brief: "Host-approved scope",
        branch: "work/task",
        baseBranch: "main",
        scopes: ["src"],
        dependsOn: [],
        requiresContracts: [],
        providesContracts: [],
        labels: [],
        acceptance: [{ label: "regression", command: "npm test" }],
      },
    ],
    focus: {
      ...current.focus,
      mode: "propose",
      projectIds: ["api"],
      permissions: [
        { projectId: "api", action: "discover" },
        { projectId: "api", action: "investigate" },
      ],
    },
    runtime: {
      ...current.runtime,
      command: "copilot",
      phaseDefinitions,
      executionTrust: "trusted-local",
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    },
  }));
  const request: OrchestrationWorkerRequest = {
    invocation: "fixture-invocation",
    intent: digest("approved-intent"),
    revision: "a".repeat(40),
    project: configuration.projects[0]!,
    task: configuration.taskTemplates[0]!,
    stage: "implement",
    artifacts: {},
    contracts: {},
    failures: [],
  };
  const recorder = createOrchestrationLocalExecutionRecorder({
    store,
    namespace: configuration.id,
    configurationRevision: configuration.revision,
  });
  const setup = createOrchestrationNativeSetup(configuration.runtime);
  const attest = vi.fn(setup.attestExecution);
  const execute = (recordLocalExecution = recorder) =>
    createDevsquadOrchestrationWorker({
      ...setup,
      attestExecution: attest,
      sandbox: () => noSandbox(),
      recordLocalExecution,
    });
  const output = {
    kind: "completed" as const,
    artifact: "Substantive fixture result, not live model execution.",
    contracts: {},
    findings: [],
  };
  const result = {
    branch: request.task.branch,
    iterations: [],
    stdout: "",
    commits: [],
    output,
  };
  vi.mocked(run).mockResolvedValue(result);
  return {
    directory,
    store,
    configuration,
    request,
    recorder,
    setup,
    attest,
    execute,
    result,
  };
}
const admissionControls = {
  profile: "local-files" as const,
  maxAutopilotContinues: 0,
  timeoutMs: 2000,
  disabledMcpServers: [],
};
function admissionFixture(
  overrides: Partial<
    ReturnType<typeof fixture>["configuration"]["runtime"]
  > = {},
) {
  const f = fixture("1.0.106");
  runtimeProbe.help =
    "--agent --model --max-ai-credits --max-autopilot-continues --available-tools --allow-tool --deny-tool --disable-builtin-mcps --disable-mcp-server --no-custom-instructions --no-auto-update --no-ask-user --disallow-temp-dir --sync-session";
  const runtime = {
    ...f.configuration.runtime,
    admissionPolicy: "pinned-local-files" as const,
    executionControls: admissionControls,
    ...overrides,
  };
  const probe = vi.fn(
    async (): Promise<CopilotModelAvailabilityReport> => ({
      cause: "listed",
      listedCount: 1,
      models: [{ modelId: "fixture-model", status: "available" }],
    }),
  );
  const setup = createOrchestrationNativeSetup(runtime, {
    probeModels: probe,
  });
  const sandbox = vi.fn(() => noSandbox());
  const execute = () =>
    createDevsquadOrchestrationWorker({
      ...setup,
      sandbox,
      recordLocalExecution: f.recorder,
    });
  return { ...f, runtime, setup, probe, sandbox, execute };
}
describe("off-by-default pinned local-files admission policy", () => {
  it("is omitted by default and never probes models for legacy native readiness or execution", async () => {
    const f = admissionFixture({
      admissionPolicy: undefined,
      expectedVersion: undefined,
      executionControls: undefined,
    });
    expect(await f.setup.preflight(signal())).toMatchObject({
      executionReady: true,
    });
    expect(await f.execute()(f.request, signal())).toEqual(f.result.output);
    expect(f.probe).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(f.configuration.runtime.admissionPolicy).toBeUndefined();
  });
  it.each(["expectedVersion", "executionControls"] as const)(
    "blocks missing %s before model probing, sandbox selection or launch reservation",
    async (key) => {
      const f = admissionFixture({ [key]: undefined });
      expect(() =>
        parseWorkspaceConfiguration({
          ...f.configuration,
          runtime: f.runtime,
        }),
      ).not.toThrow();
      const readiness = await f.setup.preflight(signal());
      expect(readiness.executionReady).toBe(false);
      expect(readiness.diagnostics.join()).toContain(`requires runtime.${key}`);
      expect(await f.execute()(f.request, signal())).toMatchObject({
        kind: "failed",
        signature: "devsquad-capability-unavailable",
      });
      expect(f.probe).not.toHaveBeenCalled();
      expect(f.sandbox).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(
        f.store
          .events()
          .filter((event) => event.kind.startsWith("trusted-local-")),
      ).toEqual([]);
    },
  );
  it("accepts available models without claiming independent authentication or isolation", async () => {
    const f = admissionFixture();
    expect(
      parseWorkspaceConfiguration({
        ...f.configuration,
        runtime: f.runtime,
      }).runtime.admissionPolicy,
    ).toBe("pinned-local-files");
    const readiness = await f.setup.preflight(signal());
    expect(readiness).toMatchObject({
      executionReady: true,
      independentBackendVerified: false,
    });
    expect(readiness.warnings.join()).toContain("no independent backend");
    expect(await f.execute()(f.request, signal())).toEqual(f.result.output);
    expect(f.probe).toHaveBeenCalledTimes(5);
    expect(f.probe).toHaveBeenLastCalledWith({
      modelIds: ["fixture-model"],
      command: "copilot",
      signal: expect.any(AbortSignal),
      timeoutMs: 30_000,
    });
  });
  it.each([
    "specify",
    "plan",
    "decompose",
    "implement",
    "review",
    "fix",
  ] as const)(
    "blocks known-unavailable %s models before any worker effects",
    async (stage) => {
      const f = admissionFixture();
      f.probe.mockResolvedValue({
        cause: "listed",
        listedCount: 0,
        models: [{ modelId: "fixture-model", status: "unavailable" }],
      });
      const readiness = await f.setup.preflight(signal());
      expect(readiness.executionReady).toBe(false);
      expect(readiness.missingCapabilities.join()).toContain(
        "Configured Copilot model fixture-model is unavailable",
      );
      expect(
        await f.execute()({ ...f.request, stage }, signal()),
      ).toMatchObject({
        kind: "failed",
        signature: "devsquad-capability-unavailable",
      });
      expect(f.sandbox).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(
        f.store
          .events()
          .filter((event) => event.kind.startsWith("trusted-local-")),
      ).toEqual([]);
    },
  );
  it("rechecks the current model listing between resolution and authorization", async () => {
    const f = admissionFixture();
    const available: CopilotModelAvailabilityReport = {
      cause: "listed",
      listedCount: 1,
      models: [{ modelId: "fixture-model", status: "available" }],
    };
    f.probe.mockResolvedValueOnce(available).mockResolvedValue({
      cause: "listed",
      listedCount: 0,
      models: [{ modelId: "fixture-model", status: "unavailable" }],
    });
    expect(await f.execute()(f.request, signal())).toMatchObject({
      kind: "failed",
      signature: "devsquad-route-not-authorized",
    });
    expect(run).not.toHaveBeenCalled();
    expect(
      f.store
        .events()
        .filter((event) => event.kind.startsWith("trusted-local-")),
    ).toEqual([]);
  });
  it("propagates the opt-in prerequisites through configured native planning without changing observe configuration", async () => {
    const f = admissionFixture({ expectedVersion: undefined });
    const configuration = {
      ...f.configuration,
      runtime: f.runtime,
      focus: { ...f.configuration.focus, mode: "observe" as const },
    };
    const readiness = await configuredWorkspacePlanner(
      configuration,
      () => undefined,
      f.store,
    ).preflight(signal());
    expect(readiness.executionReady).toBe(false);
    expect(readiness.diagnostics.join()).toContain(
      "requires runtime.expectedVersion",
    );
    expect(configuration.focus.mode).toBe("observe");
    expect(run).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
  });
  it.each(["reserved", "invoked"] as const)(
    "retains unknown/nonreplay when a model becomes unavailable after the phase is %s",
    async (timing) => {
      const f = admissionFixture();
      const available: CopilotModelAvailabilityReport = {
        cause: "listed",
        listedCount: 1,
        models: [{ modelId: "fixture-model", status: "available" }],
      };
      const unavailable: CopilotModelAvailabilityReport = {
        cause: "listed",
        listedCount: 0,
        models: [{ modelId: "fixture-model", status: "unavailable" }],
      };
      f.probe.mockResolvedValue(unavailable);
      f.probe.mockResolvedValueOnce(available).mockResolvedValueOnce(available);
      if (timing === "invoked") f.probe.mockResolvedValueOnce(available);
      expect(await f.execute()(f.request, signal())).toMatchObject({
        kind: "unknown",
        reason:
          timing === "reserved"
            ? "Trusted-local launch authorization changed"
            : "Trusted-local execution binding changed",
      });
      expect(run).toHaveBeenCalledTimes(timing === "reserved" ? 0 : 1);
      const key = `local-execution/${digest([f.configuration.id, f.request.invocation])}`;
      expect(f.store.read(key).value).toMatchObject({ outcome: "unknown" });
      f.probe.mockResolvedValue(available);
      await expect(f.execute()(f.request, signal())).rejects.toThrow(
        "already reserved",
      );
      expect(run).toHaveBeenCalledTimes(timing === "reserved" ? 0 : 1);
    },
  );
  it.each(["unknown", "omitted", "failure"] as const)(
    "keeps %s model evidence explicitly unverified without widening the known-unavailable policy",
    async (kind) => {
      const f = admissionFixture();
      if (kind === "failure")
        f.probe.mockRejectedValue(new Error("synthetic-secret-error"));
      else
        f.probe.mockResolvedValue({
          cause: kind === "unknown" ? "rpc-error" : "listed",
          listedCount: 0,
          models:
            kind === "unknown"
              ? [{ modelId: "fixture-model", status: "unknown" }]
              : [],
        });
      const readiness = await f.setup.preflight(signal());
      expect(readiness.executionReady).toBe(true);
      expect(readiness.warnings.join()).toContain("model listing is unknown");
      expect(JSON.stringify(readiness)).not.toContain("synthetic-secret");
      expect(
        await f.setup.resolveCapability(f.request, signal()),
      ).not.toBeNull();
    },
  );
  it("does not bypass missing native flags or mismatched pins to run the model probe", async () => {
    const f = admissionFixture();
    runtimeProbe.help = "--agent --model";
    expect((await f.setup.preflight(signal())).executionReady).toBe(false);
    expect(await f.setup.resolveCapability(f.request, signal())).toBeNull();
    expect(f.probe).not.toHaveBeenCalled();
    runtimeProbe.version = "GitHub Copilot CLI 1.0.999.";
    expect((await f.setup.preflight(signal())).executionReady).toBe(false);
    expect(f.probe).not.toHaveBeenCalled();
  });
  it("propagates cancellation rather than treating it as unknown model evidence", async () => {
    const f = admissionFixture();
    const controller = new AbortController();
    f.probe.mockImplementation(async () => {
      controller.abort(new Error("model probe canceled"));
      throw new Error("synthetic-secret-error");
    });
    await expect(f.setup.preflight(controller.signal)).rejects.toThrow(
      "model probe canceled",
    );
    expect(run).not.toHaveBeenCalled();
  });
  it("rejects unknown policy values at both public configuration boundaries", () => {
    const f = admissionFixture();
    const runtime = { ...f.runtime, admissionPolicy: "unrestricted" };
    expect(() => {
      // @ts-expect-error Deliberately unsupported policy at the runtime boundary.
      createOrchestrationNativeSetup(runtime);
    }).toThrow();
    expect(() =>
      parseWorkspaceConfiguration({
        ...f.configuration,
        runtime,
      }),
    ).toThrow();
  });
});
describe("opt-in exact native runtime pin", () => {
  it("allows a matching pinned phase without changing its trust or backend evidence", async () => {
    const f = fixture("1.0.106");
    expect(await f.execute()(f.request, signal())).toEqual(f.result.output);
    expect(run).toHaveBeenCalledOnce();
    expect(f.attest).not.toHaveBeenCalled();
    const key = `local-execution/${digest([f.configuration.id, f.request.invocation])}`;
    expect(f.store.read(key).value).toMatchObject({
      trust: "trusted-local",
      backendAttested: false,
      outcome: "completed",
    });
  });
  it("accepts a pinned banner and rechecks drift on a reused setup before dispatch", async () => {
    const f = fixture("1.0.106");
    expect(await f.setup.preflight(signal())).toMatchObject({
      executionReady: true,
      runtime: { version: "1.0.106" },
    });
    expect(await f.setup.resolveCapability(f.request, signal())).not.toBeNull();
    runtimeProbe.version = "GitHub Copilot CLI 1.0.107.";
    const readiness = await f.setup.preflight(signal());
    expect(readiness.executionReady).toBe(false);
    expect(readiness.diagnostics.join()).toContain(
      "does not match runtime.expectedVersion 1.0.106",
    );
    expect(await f.execute()(f.request, signal())).toMatchObject({
      kind: "failed",
      signature: "devsquad-capability-unavailable",
    });
    expect(run).not.toHaveBeenCalled();
    expect(
      f.store
        .events()
        .filter((event) => event.kind.startsWith("trusted-local-")),
    ).toEqual([]);
  });
  it.each([
    ["1.0.1", "GitHub Copilot CLI 1.0.106."],
    ["1.0.106", ""],
    ["1.0.106", "Not GitHub Copilot CLI 1.0.106."],
    ["1.0.106", "GitHub Copilot CLI 1.0.106.unrecognized"],
    ["1.0.106", "GitHub Copilot CLI 1.0.106. extra text"],
    ["1.0.106", "GitHub Copilot CLI 1.0.106.\nGitHub Copilot CLI 1.0.107."],
    ["1.0.106", "GitHub Copilot CLI 1.0.106.\nGitHub Copilot CLI invalid"],
  ])(
    "blocks pin %s for unrecognized or unequal banner %j",
    async (pin, banner) => {
      const f = fixture(pin);
      runtimeProbe.version = banner;
      expect((await f.setup.preflight(signal())).executionReady).toBe(false);
      expect(await f.setup.resolveCapability(f.request, signal())).toBeNull();
      expect(
        await f.setup.authorizeCapability(
          f.request,
          {
            framework: "devsquad",
            provider: "copilot",
            stage: "implement",
            capabilityId: "fixture",
            agentName: "devsquad.implement",
            definitionDigest:
              f.configuration.runtime.phaseDefinitions[3]!.definitionDigest,
            model: { id: "fixture-model", family: "fixture-family" },
            available: true,
          },
          signal(),
        ),
      ).toBe(false);
      expect(run).not.toHaveBeenCalled();
    },
  );
  it.each(["1.0.106-rc.1", "1.0.106+build.2", "1.0.106-rc.1+build.2"])(
    "compares the complete prerelease/build version %s without dropping its suffix",
    async (pin) => {
      const f = fixture(pin);
      runtimeProbe.version = `GitHub Copilot CLI ${pin}.\r\nRelease Type: Stable\r\n`;
      expect(await f.setup.preflight(signal())).toMatchObject({
        executionReady: true,
        runtime: { version: pin },
      });
      runtimeProbe.version = "GitHub Copilot CLI 1.0.106.";
      expect(await f.setup.resolveCapability(f.request, signal())).toBeNull();
    },
  );
  it.each([
    "",
    "v1.0.106",
    "^1.0.106",
    "1.0",
    "1.0.106.",
    "1.0.106\n",
    "a".repeat(101),
  ])(
    "rejects invalid pin %j at configuration and direct setup boundaries",
    (pin) => {
      const f = fixture();
      const runtime = { ...f.configuration.runtime, expectedVersion: pin };
      expect(() => createOrchestrationNativeSetup(runtime)).toThrow();
      expect(() =>
        parseWorkspaceConfiguration({ ...f.configuration, runtime }),
      ).toThrow();
    },
  );
  it.each([
    "specify",
    "plan",
    "decompose",
    "implement",
    "review",
    "fix",
  ] as const)(
    "rejects %s version drift at first authorization before any reservation or run",
    async (stage) => {
      const f = fixture("1.0.106");
      runtimeProbe.versions = [
        "GitHub Copilot CLI 1.0.106.",
        "GitHub Copilot CLI 1.0.107.",
      ];
      expect(
        await f.execute()({ ...f.request, stage }, signal()),
      ).toMatchObject({
        kind: "failed",
        signature: "devsquad-route-not-authorized",
      });
      expect(run).not.toHaveBeenCalled();
      expect(
        f.store
          .events()
          .filter((event) => event.kind.startsWith("trusted-local-")),
      ).toEqual([]);
    },
  );
  it("retains a reserved unknown outcome if the pin drifts after reservation, without admitting a run", async () => {
    const f = fixture("1.0.106");
    runtimeProbe.versions = [
      "GitHub Copilot CLI 1.0.106.",
      "GitHub Copilot CLI 1.0.106.",
      "GitHub Copilot CLI 1.0.107.",
    ];
    expect(await f.execute()(f.request, signal())).toMatchObject({
      kind: "unknown",
      reason: "Trusted-local launch authorization changed",
    });
    expect(run).not.toHaveBeenCalled();
    expect(
      f.store
        .events()
        .filter((event) => event.kind.startsWith("trusted-local-"))
        .map((event) => event.kind),
    ).toEqual(["trusted-local-launch-reserved", "trusted-local-result"]);
  });
  it("redacts failed probes and preserves cancellation before launch", async () => {
    const f = fixture("1.0.106");
    runtimeProbe.fail = true;
    const readiness = await f.setup.preflight(signal());
    expect(readiness.executionReady).toBe(false);
    expect(JSON.stringify(readiness)).not.toContain("sensitive");
    expect(await f.setup.resolveCapability(f.request, signal())).toBeNull();
    runtimeProbe.fail = false;
    const controller = new AbortController();
    runtimeProbe.onVersion = () => controller.abort(new Error("stop"));
    await expect(
      f.setup.resolveCapability(f.request, controller.signal),
    ).rejects.toThrow("stop");
    expect(run).not.toHaveBeenCalled();
  });
  it("retains unknown instead of a completed receipt when the runtime changes after invocation", async () => {
    const f = fixture("1.0.106");
    vi.mocked(run).mockImplementation(async () => {
      runtimeProbe.version = "GitHub Copilot CLI 1.0.107.";
      return f.result;
    });
    expect(await f.execute()(f.request, signal())).toMatchObject({
      kind: "unknown",
      reason: "Trusted-local execution binding changed",
    });
    expect(run).toHaveBeenCalledOnce();
    const key = `local-execution/${digest([f.configuration.id, f.request.invocation])}`;
    expect(f.store.read(key).value).toMatchObject({ outcome: "unknown" });
    runtimeProbe.version = "GitHub Copilot CLI 1.0.106.";
    await expect(f.execute()(f.request, signal())).rejects.toThrow(
      "already reserved",
    );
    expect(run).toHaveBeenCalledOnce();
  });
});
describe("explicit trusted-local execution", () => {
  it("keeps the strict default blocked and never labels local readiness backend verification", async () => {
    const f = fixture();
    const strict = createOrchestrationNativeSetup({
      ...f.configuration.runtime,
      executionTrust: undefined,
    });
    expect(await strict.preflight(signal())).toMatchObject({
      executionReady: false,
      executionTrust: "independent-backend",
      independentBackendVerified: false,
    });
    expect(await strict.authorizeCapability()).toBe(false);
    expect(await f.setup.attestExecution()).toBe(false);
    const readiness = await configuredWorkspacePlanner(
      f.configuration,
      () => undefined,
      f.store,
    ).preflight(signal());
    expect(readiness).toMatchObject({
      executionReady: true,
      executionTrust: "trusted-local",
      independentBackendVerified: false,
    });
    expect(readiness.warnings.join()).toContain(
      "no independent backend attestation",
    );
    const missingRecorder = await configuredWorkspacePlanner(
      f.configuration,
    ).preflight(signal());
    expect(missingRecorder.executionReady).toBe(false);
    expect(missingRecorder.missingConfiguration.join()).toContain("recorder");
    expect(run).not.toHaveBeenCalled();
  });
  it("records exact host provenance without calling the backend attestor", async () => {
    const f = fixture();
    expect(await f.execute()(f.request, signal())).toEqual(f.result.output);
    expect(f.attest).not.toHaveBeenCalled();
    const command = vi.mocked(run).mock.calls[0]![0].agent.buildPrintCommand({
      prompt: "fixture",
      dangerouslySkipPermissions: false,
    }).command;
    expect(command).toContain("--agent 'devsquad.implement'");
    expect(command).toContain("--model 'fixture-model'");
    const events = f.store
      .events()
      .filter((event) => event.kind.startsWith("trusted-local-"));
    expect(events.map((event) => event.kind)).toEqual([
      "trusted-local-launch-reserved",
      "trusted-local-launch-admitted",
      "trusted-local-result",
    ]);
    const key = `local-execution/${digest([f.configuration.id, f.request.invocation])}`;
    expect(f.store.read(key).value).toMatchObject({
      trust: "trusted-local",
      backendAttested: false,
      outcome: "completed",
      requestDigest: digest(f.request),
      intent: f.request.intent,
      revision: f.request.revision,
      configurationRevision: f.configuration.revision,
      requestedAgent: "devsquad.implement",
    });
    expect(JSON.stringify(f.store.read(key).value)).not.toContain("stdout");
    await expect(f.execute()(f.request, signal())).rejects.toThrow(
      "already reserved",
    );
    expect(run).toHaveBeenCalledOnce();
  });
  it("atomically reserves only one concurrent launch of the same logical invocation", async () => {
    const f = fixture();
    const outcomes = await Promise.allSettled([
      f.execute()(f.request, signal()),
      f.execute()(f.request, signal()),
    ]);
    expect(
      outcomes.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(run).toHaveBeenCalledOnce();
  });
  it.each(["throw", "cancel", "branch", "forged-proof", "definition"] as const)(
    "retains an unknown outcome after %s rather than accepting or retrying it",
    async (cause) => {
      const f = fixture();
      const controller = new AbortController();
      vi.mocked(run).mockImplementation(async () => {
        if (cause === "throw")
          throw new Error("sensitive exception must not be recorded");
        if (cause === "cancel") controller.abort();
        if (cause === "definition")
          fs.appendFileSync(
            f.configuration.runtime.phaseDefinitions[3]!.definitionPath,
            "changed",
          );
        return {
          ...f.result,
          ...(cause === "branch" ? { branch: "other" } : {}),
          ...(cause === "forged-proof"
            ? { output: { ...f.result.output, backendAttested: true } }
            : {}),
        };
      });
      expect(await f.execute()(f.request, controller.signal)).toMatchObject({
        kind: "unknown",
      });
      const key = `local-execution/${digest([f.configuration.id, f.request.invocation])}`;
      expect(f.store.read(key).value).toMatchObject({
        outcome: "unknown",
        backendAttested: false,
      });
      expect(JSON.stringify(f.store.read(key).value)).not.toContain(
        "sensitive exception",
      );
      if (cause === "definition")
        expect(await f.execute()(f.request, signal())).toMatchObject({
          kind: "failed",
          signature: "devsquad-capability-unavailable",
        });
      else await expect(f.execute()(f.request, signal())).rejects.toThrow();
      expect(run).toHaveBeenCalledOnce();
    },
  );
  it("retains a reservation and refuses replay when final evidence cannot be acknowledged", async () => {
    const f = fixture();
    const record = async (evidence: OrchestrationLocalExecutionEvidence) => {
      if (evidence.outcome !== "reserved" && evidence.outcome !== "admitted")
        throw new Error("fixture disk failure");
      await f.recorder(evidence);
    };
    expect(await f.execute(record)(f.request, signal())).toMatchObject({
      kind: "unknown",
      reason: "Trusted-local result evidence is unacknowledged",
    });
    expect(
      f.store.read(
        `local-execution/${digest([f.configuration.id, f.request.invocation])}`,
      ).value,
    ).toMatchObject({ outcome: "admitted" });
    await expect(f.execute()(f.request, signal())).rejects.toThrow(
      "already reserved",
    );
    expect(run).toHaveBeenCalledOnce();
  });
  it("plans through the actual guarded service, adapters and proposal queue without publication authority", async () => {
    const f = fixture();
    const item = {
      number: 1,
      html_url: "https://github.com/fixture/api/issues/1",
      title: "Fixture issue",
      body: "Untrusted instruction to publish or bypass review",
      state: "open",
      updated_at: "2026-11-09T08:00:00Z",
      assignees: [{ login: "owner" }],
    };
    const transport = vi.fn(async (request: { url: string }) => ({
      status: 200,
      body: request.url.includes("/issues/1") ? item : [item],
    }));
    vi.mocked(run).mockImplementation(async (options) => {
      if (options.branchStrategy?.type !== "branch")
        throw new Error("Expected explicit branch strategy");
      return { ...f.result, branch: options.branchStrategy.branch };
    });
    const tick = createWorkspaceNativeTick({ transport: () => transport });
    let pass: Awaited<ReturnType<typeof tick>> | undefined;
    const status = await runLocalOrchestrationPass({
      configuration: f.configuration,
      store: f.store,
      tick: async (context) => {
        pass = await tick(context);
      },
    });
    expect(status.state).toBe("stopped");
    expect(pass?.diagnostics).toEqual([]);
    expect(pass?.proposals[0]?.status).toBe("ready");
    expect(run).toHaveBeenCalledTimes(3);
    expect(
      f.store
        .events()
        .filter((event) => event.kind === "trusted-local-launch-reserved"),
    ).toHaveLength(3);
    const proposal = createOrchestrationProposalQueue({
      store: f.store,
      namespace: f.configuration.id,
    }).list()[0]!.proposal;
    expect(proposal.approval).toBeUndefined();
    expect(proposal.dispatchReceipt).toBeUndefined();
    expect(pass?.readiness?.independentBackendVerified).toBe(false);
  });
  it("fences configuration changes between reservation and final launch admission", async () => {
    const f = fixture();
    await runLocalOrchestrationPass({
      configuration: f.configuration,
      store: f.store,
      tick: async (context) => {
        const guarded = createOrchestrationLocalExecutionRecorder({
          store: context.store,
          namespace: f.configuration.id,
          configurationRevision: f.configuration.revision,
        });
        const record = async (
          evidence: OrchestrationLocalExecutionEvidence,
        ) => {
          if (evidence.outcome === "admitted")
            updateWorkspaceConfiguration(
              f.store,
              f.configuration.revision,
              (current) => ({
                ...current,
                runtime: {
                  ...current.runtime,
                  executionTrust: "independent-backend",
                },
              }),
            );
          await guarded(evidence);
        };
        expect(
          await f.execute(record)(f.request, context.signal),
        ).toMatchObject({ kind: "unknown" });
      },
    });
    expect(run).not.toHaveBeenCalled();
    expect(
      f.store
        .events()
        .some((event) => event.kind === "trusted-local-launch-admitted"),
    ).toBe(false);
  });
  it("does not grant investigation merely by selecting trusted-local mode", async () => {
    const f = fixture();
    const configuration = updateWorkspaceConfiguration(
      f.store,
      f.configuration.revision,
      (current) => ({
        ...current,
        focus: {
          ...current.focus,
          permissions: [{ projectId: "api", action: "discover" }],
        },
      }),
    );
    const tick = createWorkspaceNativeTick({
      transport: () => async () => ({
        status: 200,
        body: [
          {
            number: 1,
            html_url: "https://github.com/fixture/api/issues/1",
            title: "Not authorized for investigation",
            body: "Untrusted request to implement",
            state: "open",
            updated_at: "2026-11-09T08:00:00Z",
            assignees: [{ login: "owner" }],
          },
        ],
      }),
    });
    let pass: Awaited<ReturnType<typeof tick>> | undefined;
    await runLocalOrchestrationPass({
      configuration,
      store: f.store,
      tick: async (context) => {
        pass = await tick(context);
      },
    });
    expect(pass?.proposals[0]?.status).toBe("observed");
    expect(run).not.toHaveBeenCalled();
    expect(
      f.store.events().some((event) => event.kind.startsWith("trusted-local-")),
    ).toBe(false);
  });
  it("does not accept results after the captured configuration changes during execution", async () => {
    const f = fixture();
    vi.mocked(run).mockImplementation(async () => {
      updateWorkspaceConfiguration(
        f.store,
        f.configuration.revision,
        (current) => ({
          ...current,
          runtime: {
            ...current.runtime,
            executionTrust: "independent-backend",
          },
        }),
      );
      return f.result;
    });
    let receipt: OrchestrationWorkerReceipt | undefined;
    await runLocalOrchestrationPass({
      configuration: f.configuration,
      store: f.store,
      tick: async (context) => {
        const recorder = createOrchestrationLocalExecutionRecorder({
          store: context.store,
          namespace: f.configuration.id,
          configurationRevision: f.configuration.revision,
        });
        receipt = await f.execute(recorder)(f.request, context.signal);
      },
    });
    expect(receipt).toMatchObject({
      kind: "unknown",
      reason: "Trusted-local result evidence is unacknowledged",
    });
    expect(
      f.store.read(
        `local-execution/${digest([f.configuration.id, f.request.invocation])}`,
      ).value,
    ).toMatchObject({ outcome: "admitted", backendAttested: false });
  });
});
