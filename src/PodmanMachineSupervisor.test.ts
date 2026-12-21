import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = path.resolve(
  "deploy",
  "podman",
  "windows",
  "Ensure-PodmanMachine.ps1",
);
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    fs.rmSync(folder, { recursive: true, force: true });
});

// A stub podman: `machine inspect` prints ./state (or fails if ./missing
// exists); `machine start` records the call and writes "running" unless
// ./fail exists.
const stub = [
  "@echo off",
  'if "%2"=="inspect" goto inspect',
  'if "%2"=="start" goto start',
  "exit /b 3",
  ":inspect",
  'if exist "%~dp0missing" (echo Error: no such machine 1>&2& exit /b 125)',
  'type "%~dp0state"',
  "exit /b 0",
  ":start",
  'echo %*>>"%~dp0calls"',
  'if exist "%~dp0fail" (echo boom 1>&2& exit /b 1)',
  'echo running>"%~dp0state"',
  "exit /b 0",
  "",
].join("\r\n");

function fixture(state: string, flags: ("missing" | "fail")[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "podman-supervisor-"));
  folders.push(dir);
  fs.writeFileSync(path.join(dir, "podman.cmd"), stub);
  fs.writeFileSync(path.join(dir, "state"), `${state}\r\n`);
  for (const flag of flags) fs.writeFileSync(path.join(dir, flag), "");
  const log = path.join(dir, "logs", "supervisor.log");
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      "-MachineName",
      "test-machine",
      "-Podman",
      path.join(dir, "podman.cmd"),
      "-LogPath",
      log,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60_000 },
  );
  const read = (name: string) =>
    fs.existsSync(name) ? fs.readFileSync(name, "utf8") : "";
  return {
    code: result.status,
    log: read(log),
    calls: read(path.join(dir, "calls")),
    state: read(path.join(dir, "state")).trim(),
  };
}

describe.skipIf(process.platform !== "win32")(
  "Ensure-PodmanMachine.ps1",
  () => {
    it("leaves a running or starting machine alone and logs nothing", () => {
      for (const state of ["running", "Starting"]) {
        const result = fixture(state);
        expect(result.code).toBe(0);
        expect(result.calls).toBe("");
        expect(result.log).toBe("");
      }
    }, 60_000);

    it("starts a stopped machine and logs the recovery", () => {
      const result = fixture("stopped");
      expect(result.code).toBe(0);
      expect(result.calls.trim()).toBe("machine start test-machine --quiet");
      expect(result.state).toBe("running");
      expect(result.log).toMatch(/test-machine state=stopped; starting/);
      expect(result.log).toMatch(/test-machine started/);
    }, 60_000);

    it("reports a failed start and a missing machine without creating one", () => {
      const failed = fixture("stopped", ["fail"]);
      expect(failed.code).toBe(1);
      expect(failed.log).toMatch(/error: start exit=1 state=stopped/);
      const missing = fixture("stopped", ["missing"]);
      expect(missing.code).toBe(2);
      expect(missing.calls).toBe("");
      expect(missing.log).toMatch(/error: podman machine inspect failed/);
    }, 60_000);
  },
);
