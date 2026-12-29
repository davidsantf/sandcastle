import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readLocalOrchestrationOwnerState,
  runLocalOrchestrationPass,
} from "./LocalOrchestrationService.js";
import { localServiceConfiguration } from "./LocalOrchestrationServiceTestSupport.js";
import { orchestrationServiceDigest } from "./OrchestrationOperations.js";
import { OrchestrationWorkspaceStore } from "./OrchestrationWorkspace.js";

// R1e: native Windows conformance for the service-owner takeover decision.
// Windows has no coordinator kernel lock, so takeover rests on the PID probe.

const children: ChildProcess[] = [];
const stores: OrchestrationWorkspaceStore[] = [];
const folders: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited(child);
    }
  }
  for (const store of stores.splice(0)) store.close();
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

const exited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()));

function liveChild() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  children.push(child);
  return child.pid!;
}

function fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "sandcastle-r1e-"));
  folders.push(directory);
  const filename = path.join(directory, "orchestration.sqlite");
  const store = new OrchestrationWorkspaceStore(filename);
  stores.push(store);
  const configuration = localServiceConfiguration();
  const key = `service-owner/${orchestrationServiceDigest(configuration.id)}`;
  const record = (owner: Record<string, unknown>) =>
    expect(
      store.compareAndSwap(
        key,
        0,
        { ownerId: "prior-owner", hostname: os.hostname(), ...owner },
        { kind: "fixture", at: new Date().toISOString() },
      ),
    ).toBe(true);
  const state = () => readLocalOrchestrationOwnerState(store, configuration.id);
  const pass = () =>
    runLocalOrchestrationPass({
      configuration,
      store,
      tick: async () => undefined,
    });
  // Zero-mutation evidence: the owner record and the append-only journal.
  const journal = () => ({
    owner: store.read(key),
    events: store.recentEvents(200).length,
  });
  return { filename, store, record, state, pass, journal };
}

function deniedProbe(pid: number, code: "EPERM" | "EACCES") {
  const kill = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((target, signal) => {
    if (target === pid && signal === 0)
      throw Object.assign(new Error(`kill ${code}`), { code });
    return kill(target, signal);
  });
}

function nativeProbeCode(pid: number) {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return error instanceof Error && "code" in error ? error.code : "unknown";
  }
}
// PID 4 is the Windows System process; unelevated probes are denied.
const systemPid = 4;
const nativeDenied =
  process.platform === "win32" && nativeProbeCode(systemPid) === "EPERM";

describe.runIf(process.platform === "win32")(
  "R1e native Windows service-owner liveness",
  () => {
    it("reads a live legacy owner as active and refuses takeover without mutation", async () => {
      const f = fixture();
      f.record({ pid: liveChild(), state: "active" });
      expect(f.state()).toBe("active");
      const before = f.journal();
      await expect(f.pass()).rejects.toThrow(
        "service-already-owned: live or unverified legacy owner",
      );
      expect(f.journal()).toEqual(before);
    });

    it("reads the same owner as dead only after its process has exited, then permits takeover", async () => {
      const f = fixture();
      const pid = liveChild();
      f.record({ pid, state: "active" });
      expect(f.state()).toBe("active");
      const child = children.at(-1)!;
      child.kill();
      await exited(child);
      expect(f.state()).toBe("dead");
      await expect(f.pass()).resolves.toBeDefined();
      expect(f.state()).toBe("released");
      expect(f.journal().owner.value).toMatchObject({
        pid: process.pid,
        state: "released",
      });
      expect(f.journal().owner.value).not.toMatchObject({
        ownerId: "prior-owner",
      });
    });

    it.each(["EPERM", "EACCES"] as const)(
      "never reads an injected %s probe as dead and leaves the owner untouched",
      async (code) => {
        const f = fixture();
        const pid = liveChild();
        f.record({ pid, state: "active" });
        deniedProbe(pid, code);
        const before = f.journal();
        expect(() => f.state()).toThrow(
          "service owner liveness could not be confirmed",
        );
        await expect(f.pass()).rejects.toThrow(
          "service owner liveness could not be confirmed",
        );
        expect(f.journal()).toEqual(before);
      },
    );

    it.skipIf(!nativeDenied)(
      "never reads a natively permission-denied owner PID as dead",
      async () => {
        const f = fixture();
        f.record({ pid: systemPid, state: "active" });
        const before = f.journal();
        expect(() => f.state()).toThrow(
          "service owner liveness could not be confirmed",
        );
        await expect(f.pass()).rejects.toThrow(
          "service owner liveness could not be confirmed",
        );
        expect(f.journal()).toEqual(before);
      },
    );

    it("treats a recorded PID reused by an unrelated live process as active, never dead", async () => {
      const f = fixture();
      // The record names an owner that never ran in this unrelated process.
      f.record({ ownerId: "exited-owner", pid: liveChild(), state: "active" });
      expect(f.state()).toBe("active");
      const before = f.journal();
      await expect(f.pass()).rejects.toThrow("service-already-owned");
      expect(f.journal()).toEqual(before);
    });

    it("rejects a same-PID owner recorded for another host without probing it", () => {
      const f = fixture();
      f.record({
        pid: process.pid,
        hostname: "r1e-foreign-host",
        state: "active",
      });
      const kill = vi.spyOn(process, "kill");
      const before = f.journal();
      expect(() => f.state()).toThrow("belongs to a different host");
      expect(kill).not.toHaveBeenCalled();
      expect(f.journal()).toEqual(before);
    });

    it("refuses to take over a foreign-host owner even when its PID is dead locally", async () => {
      const f = fixture();
      const pid = liveChild();
      const child = children.at(-1)!;
      child.kill();
      await exited(child);
      f.record({ pid, hostname: "r1e-foreign-host", state: "active" });
      const before = f.journal();
      await expect(f.pass()).rejects.toThrow(
        "service-already-owned: foreign-host owner",
      );
      expect(f.journal()).toEqual(before);
    });

    it("rejects a malformed lock identity as invalid ownership", () => {
      const f = fixture();
      f.record({
        pid: process.pid,
        state: "active",
        lockIdentity: "not-a-lock",
      });
      expect(() => f.state()).toThrow("invalid-service-ownership");
    });

    it("cannot confirm a lock-identity owner without a Windows coordinator lock and creates no lock file", async () => {
      const f = fixture();
      f.record({ pid: process.pid, state: "active", lockIdentity: "1:2" });
      const before = f.journal();
      expect(() => f.state()).toThrow("service-owner-lock-unavailable");
      await expect(f.pass()).rejects.toThrow("service-owner-lock-unavailable");
      expect(f.journal()).toEqual(before);
      expect(existsSync(`${f.filename}.service-owner`)).toBe(false);
    });

    it("reads a released owner as released without probing its PID", () => {
      const f = fixture();
      f.record({ pid: systemPid, state: "released" });
      const kill = vi.spyOn(process, "kill");
      expect(f.state()).toBe("released");
      expect(kill).not.toHaveBeenCalled();
    });
  },
);
