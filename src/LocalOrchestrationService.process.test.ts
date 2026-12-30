import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  existsSync,
} from "node:fs";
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
const orphans: number[] = [];
// Once a recorded PID is confirmed dead it may be reused; stop owning it.
const disown = (pids: number[]) => {
  for (const pid of pids) {
    const index = orphans.indexOf(pid);
    if (index >= 0) orphans.splice(index, 1);
  }
};
const folders: string[] = [];
const stores: OrchestrationWorkspaceStore[] = [];
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  }
  for (const pid of orphans.splice(0)) {
    if (alive(pid)) process.kill(pid);
    await waitForServiceCondition(() => !alive(pid));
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
  const start = (mode = "normal", env?: NodeJS.ProcessEnv) => {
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
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      },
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

describe.runIf(process.platform === "win32")(
  "restart during each control transition on native Windows",
  () => {
    const kill = async (child: ChildProcess) => {
      child.kill("SIGKILL");
      if (child.exitCode === null && child.signalCode === null)
        await new Promise<void>((resolve) =>
          child.once("exit", () => resolve()),
        );
    };
    const reserved = (f: ReturnType<typeof fixture>) =>
      readOrchestrationOperationSummary(f.store, f.configuration.id);
    const control = (f: ReturnType<typeof fixture>) => ({
      directory: f.controls,
      workspaceId: f.configuration.id,
    });

    it("retires an owned non-detached worker with its killed coordinator and keeps the effect unresolved", async () => {
      const f = fixture();
      const first = f.start("crash-worker");
      await first.ready();
      await waitForServiceCondition(() =>
        first.output().includes("effect-started"),
      );
      const pid = Number(/worker-pid:(\d+)/.exec(first.output())?.[1]);
      expect(pid).toBeGreaterThan(0);
      orphans.push(pid);
      expect(alive(pid)).toBe(true);
      await waitForServiceCondition(() => existsSync(`${f.marker}.worker`));
      await kill(first.child);
      // A non-detached child shares the coordinator's kill-on-close libuv job
      // and cannot outlive it. Production workers use the verified Job Object
      // instead; see the crash-job test below.
      await waitForServiceCondition(() => !alive(pid), 10_000);
      disown([pid]);
      const beats = readFileSync(`${f.marker}.worker`, "utf8");

      const second = f.start();
      await second.ready();
      await waitForServiceCondition(() =>
        second.output().includes("pass-blocked"),
      );
      const status = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      expect(status.operations).toEqual({ reserved: 1, completed: 0 });
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      expect(readFileSync(`${f.marker}.worker`, "utf8")).toBe(beats);

      await sendLocalOrchestrationControl(control(f), { action: "stop" });
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.child.exitCode).toBe(0);
      expect(reserved(f)).toEqual({ reserved: 1, completed: 0 });
    }, 90_000);

    it("terminates a Job Object worker and its detached grandchild with a killed coordinator, without replay", async () => {
      const f = fixture();
      // Launcher compilation shares the pass deadline; keep the deadline out
      // of the way so only the coordinator kill can retire the worker.
      updateWorkspaceConfiguration(f.store, f.configuration.revision, (v) => ({
        ...v,
        focus: {
          ...v.focus,
          budgets: { ...v.focus.budgets, maxRuntimeMs: 300_000 },
        },
      }));
      // Job result directories go under the fixture folder, not the shared temp.
      const first = f.start("crash-job", {
        TEMP: f.directory,
        TMP: f.directory,
      });
      await first.ready();
      await waitForServiceCondition(
        () => first.output().includes("effect-started"),
        90_000,
      );
      const pids = readFileSync(`${f.marker}.pids`, "utf8")
        .trim()
        .split(" ")
        .map(Number);
      expect(pids).toHaveLength(2);
      orphans.push(...pids);
      expect(pids.map(alive)).toEqual([true, true]);
      // A test-owned process outside the coordinator and its job.
      const beats = path.join(f.directory, "bystander.beats");
      const bystander = spawn(
        process.execPath,
        [
          "-e",
          `setInterval(()=>require("node:fs").appendFileSync(${JSON.stringify(beats)},"b"),50)`,
        ],
        { stdio: "ignore", windowsHide: true },
      );
      children.push(bystander);
      await waitForServiceCondition(() => existsSync(beats), 10_000);

      await kill(first.child);
      await waitForServiceCondition(() => !pids.some(alive), 20_000);
      disown(pids);
      expect(alive(bystander.pid!)).toBe(true);
      const seen = readFileSync(beats, "utf8").length;
      await waitForServiceCondition(
        () => readFileSync(beats, "utf8").length > seen,
      );
      const recorded = readFileSync(`${f.marker}.pids`, "utf8");

      const second = f.start();
      await second.ready();
      await waitForServiceCondition(() =>
        second.output().includes("pass-blocked"),
      );
      const status = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      expect(status.operations).toEqual({ reserved: 1, completed: 0 });
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      expect(readFileSync(`${f.marker}.pids`, "utf8")).toBe(recorded);

      await sendLocalOrchestrationControl(control(f), { action: "stop" });
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.child.exitCode).toBe(0);
      expect(reserved(f)).toEqual({ reserved: 1, completed: 0 });
    }, 180_000);

    it("keeps the original owner stopping, not stopped, when a CLI restart is killed during its drain", async () => {
      const f = fixture();
      const first = f.start("crash");
      await first.ready();
      await waitForServiceCondition(() =>
        first.output().includes("effect-started"),
      );
      const before = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      const descriptors = readdirSync(f.controls).sort();
      // The compiled CLI restart drains the active owner before starting.
      const restart = spawn(
        process.execPath,
        [
          path.resolve("dist", "main.js"),
          "orchestrate",
          "workspace",
          "restart",
          "--database",
          f.filename,
          "--control-directory",
          f.controls,
        ],
        { stdio: "ignore", windowsHide: true },
      );
      children.push(restart);
      await waitForServiceCondition(
        async () =>
          (
            await sendLocalOrchestrationControl(control(f), {
              action: "status",
            })
          ).state === "stopping",
        40_000,
      );
      expect(restart.exitCode).toBeNull();
      await kill(restart);

      await new Promise((resolve) => setTimeout(resolve, 500));
      const during = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      expect(during.state).toBe("stopping");
      expect(during.ownerId).toBe(before.ownerId);
      expect(first.child.exitCode).toBeNull();
      expect(
        readLocalOrchestrationOwnerState(f.store, f.configuration.id),
      ).toBe("active");
      expect(readdirSync(f.controls).sort()).toEqual(descriptors);
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      expect(reserved(f)).toEqual({ reserved: 1, completed: 0 });

      await kill(first.child);
      const second = f.start();
      await second.ready();
      await waitForServiceCondition(() =>
        second.output().includes("pass-blocked"),
      );
      const after = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      expect(after.ownerId).not.toBe(before.ownerId);
      expect(after.operations).toEqual({ reserved: 1, completed: 0 });
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      await sendLocalOrchestrationControl(control(f), { action: "stop" });
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.child.exitCode).toBe(0);
      expect(reserved(f)).toEqual({ reserved: 1, completed: 0 });
    }, 120_000);

    it("restarts with a narrowed focus after a kill during a focus change with an effect in flight, without replay", async () => {
      const f = fixture();
      const first = f.start("crash");
      await first.ready();
      await waitForServiceCondition(() =>
        first.output().includes("effect-started"),
      );
      const before = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      const narrowed = {
        ...before.focus,
        priorities: { app: 7 },
        budgets: { ...before.focus.budgets, maxItems: 1, maxAttempts: 1 },
      };
      const changed = await sendLocalOrchestrationControl(control(f), {
        action: "focus",
        focus: narrowed,
      });
      expect(changed.focus).toEqual(narrowed);
      expect(first.child.exitCode).toBeNull();
      await kill(first.child);

      const second = f.start();
      await second.ready();
      await waitForServiceCondition(() =>
        second.output().includes("pass-blocked"),
      );
      const status = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      expect(status.focus).toEqual(narrowed);
      expect(status.operations).toEqual({ reserved: 1, completed: 0 });
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");

      await sendLocalOrchestrationControl(control(f), { action: "stop" });
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.child.exitCode).toBe(0);
      expect(reserved(f)).toEqual({ reserved: 1, completed: 0 });
    }, 90_000);

    it("reports stopping, never stopped, while an admitted effect has not settled, and never replays it after a kill", async () => {
      const f = fixture();
      const first = f.start("crash");
      await first.ready();
      await waitForServiceCondition(() =>
        first.output().includes("effect-started"),
      );
      const stop = sendLocalOrchestrationControl(control(f), {
        action: "stop",
      }).catch(() => undefined);
      await waitForServiceCondition(
        async () =>
          (
            await sendLocalOrchestrationControl(control(f), {
              action: "status",
            })
          ).state === "stopping",
        40_000,
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(
        (await sendLocalOrchestrationControl(control(f), { action: "status" }))
          .state,
      ).toBe("stopping");
      expect(first.child.exitCode).toBeNull();
      await kill(first.child);
      await stop;

      const second = f.start();
      await second.ready();
      await waitForServiceCondition(() =>
        second.output().includes("pass-blocked"),
      );
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      expect(reserved(f)).toEqual({ reserved: 1, completed: 0 });
      await sendLocalOrchestrationControl(control(f), { action: "stop" });
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.child.exitCode).toBe(0);
    }, 90_000);

    it("restarts paused after a kill during pause drain without replay or new dispatch", async () => {
      const f = fixture();
      const first = f.start("crash");
      await first.ready();
      await waitForServiceCondition(() =>
        first.output().includes("effect-started"),
      );
      const paused = await sendLocalOrchestrationControl(control(f), {
        action: "pause",
      });
      expect(paused.state).toBe("paused");
      await kill(first.child);

      const second = f.start();
      await second.ready();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const status = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      expect(status.state).toBe("paused");
      expect(status.passes).toBe(0);
      expect(second.output()).not.toContain("pass-");
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      expect(reserved(f)).toEqual({ reserved: 1, completed: 0 });
      await sendLocalOrchestrationControl(control(f), { action: "stop" });
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.child.exitCode).toBe(0);
    }, 90_000);

    it("restarts resumed after a kill following resume without repeating a settled effect", async () => {
      const f = fixture();
      const first = f.start();
      await first.ready();
      await waitForServiceCondition(() =>
        first.output().includes("pass-ready"),
      );
      await sendLocalOrchestrationControl(control(f), { action: "pause" });
      await sendLocalOrchestrationControl(control(f), { action: "resume" });
      await kill(first.child);

      const second = f.start();
      await second.ready();
      await waitForServiceCondition(() => second.output().includes("pass-"));
      const status = await sendLocalOrchestrationControl(control(f), {
        action: "status",
      });
      expect(status.state).not.toBe("paused");
      expect(readFileSync(f.marker, "utf8")).toBe("effect\n");
      expect(reserved(f).reserved).toBe(0);
      await sendLocalOrchestrationControl(control(f), { action: "stop" });
      await waitForServiceCondition(() => second.child.exitCode !== null);
      expect(second.child.exitCode).toBe(0);
    }, 90_000);

    it("does not report idle when resumed while an admitted pass is still draining", async () => {
      const f = fixture();
      const first = f.start("crash");
      await first.ready();
      await waitForServiceCondition(() =>
        first.output().includes("effect-started"),
      );
      await sendLocalOrchestrationControl(control(f), { action: "pause" });
      const resumed = await sendLocalOrchestrationControl(control(f), {
        action: "resume",
      });
      expect(resumed.state).toBe("running");
      expect(reserved(f)).toEqual({ reserved: 1, completed: 0 });
    }, 60_000);
  },
);
