import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OrchestrationWorkspaceStore,
  initializeWorkspace,
  updateWorkspaceConfiguration,
  readWorkspaceConfiguration,
  registerWorkspaceProject,
} from "./OrchestrationWorkspace.js";
import {
  readLocalOrchestrationOwnerState,
  runLocalOrchestrationPass,
} from "./LocalOrchestrationService.js";
import { sendLocalOrchestrationControl } from "./LocalOrchestrationServiceControl.js";
import {
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
} from "./OrchestrationOperations.js";
import { waitForServiceCondition } from "./LocalOrchestrationServiceTestSupport.js";

const children: ChildProcess[] = [];
const folders: string[] = [];
const stores: OrchestrationWorkspaceStore[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  }
  for (const store of stores.splice(0)) store.close();
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), "sandcastle-service-process-"),
  );
  folders.push(directory);
  const filename = path.join(directory, "orchestration.sqlite");
  const marker = path.join(directory, "fixture-effects.txt");
  const controls = path.join(directory, "controls");
  const store = new OrchestrationWorkspaceStore(filename);
  stores.push(store);
  initializeWorkspace(store);
  registerWorkspaceProject(store, 1, {
    id: "app",
    repositoryRoot: directory,
    mode: "individual",
    hub: { kind: "github", repository: "fixture/app" },
  });
  const configuration = updateWorkspaceConfiguration(store, 2, (value) => ({
    ...value,
    pollIntervalMs: 100,
    focus: {
      ...value.focus,
      projectIds: ["app"],
      maxConcurrency: 1,
      budgets: { maxItems: 2, maxAttempts: 2, maxRuntimeMs: 10_000 },
      permissions: [{ projectId: "app", action: "discover" }],
    },
  }));
  const start = (mode = "normal") => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(
          new URL(
            "./LocalOrchestrationService.child-process.ts",
            import.meta.url,
          ),
        ),
        filename,
        controls,
        marker,
        mode,
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    children.push(child);
    let output = "";
    let errors = "";
    child.stdout!.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr!.on("data", (chunk) => {
      errors += chunk.toString();
    });
    const ready = async () => {
      await waitForServiceCondition(() => {
        if (child.exitCode !== null)
          throw new Error(`child exited before ready: ${errors}`);
        return output.includes("service-ready");
      }, 20_000);
    };
    return { child, ready, output: () => output, errors: () => errors };
  };
  return { directory, controls, filename, marker, store, configuration, start };
}

describe("real subprocess ownership, controls, and restart", () => {
  it.runIf(process.platform === "linux")(
    "does not interpret a missing legacy PID as death on Linux",
    async () => {
      const f = fixture();
      const key = `service-owner/${orchestrationServiceDigest(f.configuration.id)}`;
      const prior = {
        ownerId: "legacy-owner",
        pid: 2147483647,
        hostname: os.hostname(),
        state: "active",
      };
      expect(
        f.store.compareAndSwap(key, 0, prior, {
          kind: "service-owned",
          at: new Date().toISOString(),
        }),
      ).toBe(true);
      await expect(
        runLocalOrchestrationPass({
          configuration: f.configuration,
          store: f.store,
          tick: async () => {
            throw new Error("legacy owner unexpectedly displaced");
          },
        }),
      ).rejects.toThrow("unverified legacy owner");
      expect(f.store.read(key)).toEqual({ value: prior, version: 1 });
    },
  );

  it.runIf(process.platform === "linux")(
    "distinguishes a live PID-1 coordinator from a settled, killed coordinator with the same recorded identity",
    async () => {
      const f = fixture();
      const first = f.start("pid-1");
      await first.ready();
      await sendLocalOrchestrationControl(
        { directory: f.controls, workspaceId: f.configuration.id },
        { action: "pause" },
      );
      const passKey = `service-in-flight/${orchestrationServiceDigest(f.configuration.id)}`;
      await waitForServiceCondition(() => {
        const pass = f.store.read(passKey);
        return pass.version > 0 && pass.value === null;
      });
      const competing = f.start("pid-1");
      await waitForServiceCondition(() => competing.child.exitCode !== null);
      expect(competing.errors()).toContain("coordinator lock is held");
      expect(
        readLocalOrchestrationOwnerState(f.store, f.configuration.id),
      ).toBe("active");

      first.child.kill("SIGKILL");
      await new Promise<void>((resolve) =>
        first.child.once("exit", () => resolve()),
      );
      expect(
        readLocalOrchestrationOwnerState(f.store, f.configuration.id),
      ).toBe("dead");
      const second = f.start("pid-1");
      await second.ready();
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      await sendLocalOrchestrationControl(
        { directory: f.controls, workspaceId: f.configuration.id },
        { action: "stop" },
      );
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.child.exitCode).toBe(0);
    },
    45_000,
  );

  it.runIf(process.platform === "linux")(
    "refuses ambiguous PID-1 takeover of an interrupted pass",
    async () => {
      const f = fixture();
      const first = f.start("pid-1-crash");
      await first.ready();
      await waitForServiceCondition(() =>
        first.output().includes("effect-started"),
      );
      first.child.kill("SIGKILL");
      await new Promise<void>((resolve) =>
        first.child.once("exit", () => resolve()),
      );
      const second = f.start("pid-1");
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.errors()).toContain(
        "interrupted pass may still have a writer",
      );
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      expect(
        readOrchestrationOperationSummary(f.store, f.configuration.id).reserved,
      ).toBe(1);
    },
    45_000,
  );

  it("never repeats a killed owner's uncertain external intent", async () => {
    const f = fixture();
    const first = f.start("crash");
    await first.ready();
    await waitForServiceCondition(() =>
      first.output().includes("effect-started"),
    );
    await expect(
      runLocalOrchestrationPass({
        configuration: f.configuration,
        store: f.store,
        tick: async () => undefined,
      }),
    ).rejects.toThrow("service-already-owned");
    first.child.kill("SIGKILL");
    await new Promise<void>((resolve) =>
      first.child.once("exit", () => resolve()),
    );
    expect(
      readOrchestrationOperationSummary(f.store, f.configuration.id).reserved,
    ).toBe(1);
    const second = f.start();
    if (process.platform === "linux") {
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.errors()).toContain(
        "interrupted pass may still have a writer",
      );
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      return;
    }
    await second.ready();
    await waitForServiceCondition(() =>
      second.output().includes("pass-blocked"),
    );
    expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
    const control = { directory: f.controls, workspaceId: f.configuration.id };
    expect(
      (await sendLocalOrchestrationControl(control, { action: "status" }))
        .operations.reserved,
    ).toBe(1);
    expect(
      (await sendLocalOrchestrationControl(control, { action: "stop" })).state,
    ).toBe("stopped");
    await waitForServiceCondition(() => second.child.exitCode !== null);
    expect(second.child.exitCode).toBe(0);
    expect(readWorkspaceConfiguration(f.store).id).toBe(f.configuration.id);
  }, 45_000);

  it("allows only one service process and keeps the original control channel usable", async () => {
    const f = fixture();
    const first = f.start();
    await first.ready();
    const competing = f.start();
    await waitForServiceCondition(
      () => competing.child.exitCode !== null,
      15_000,
    );
    expect(competing.child.exitCode).not.toBe(0);
    expect(competing.errors()).toContain("service-already-owned");
    expect(existsSync(f.marker)).toBe(true);
    await sendLocalOrchestrationControl(
      { directory: f.controls, workspaceId: f.configuration.id },
      { action: "stop" },
    );
    await waitForServiceCondition(() => first.child.exitCode !== null);
    expect(first.child.exitCode).toBe(0);
    expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
  }, 40_000);
});
