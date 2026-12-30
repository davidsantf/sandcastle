import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { copilot } from "./AgentProvider.js";
import { copilotExecutionControlsSchema } from "./CopilotExecutionControls.js";
import { noSandbox } from "./sandboxes/no-sandbox.js";
import { windowsJobTermination } from "./sandboxes/windowsJob.js";
import { makeSandboxFromHandle } from "./SandboxFactory.js";
import { defaultWorkspaceConfiguration } from "./OrchestrationWorkspace.js";
import { parseWorkspaceConfiguration } from "./OrchestrationWorkspaceContract.js";

const controls = {
  profile: "local-files" as const,
  maxAiCredits: 30,
  maxAutopilotContinues: 0,
  timeoutMs: 2000,
  disabledMcpServers: ["fixture-mcp"],
};
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    fs.rmSync(folder, { recursive: true, force: true });
});
const folder = () => {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), "bounded-native-"));
  folders.push(value);
  return value;
};
describe("host-owned native execution controls", () => {
  it("omits an unselected financial ceiling without dropping file-only or process controls", () => {
    const { maxAiCredits: _removed, ...uncapped } = controls;
    const agent = copilot("auto", {
      executionControls: uncapped,
      fileScopes: ["src/value.txt"],
      readOnly: true,
    });
    const command = agent.buildPrintCommand({
      prompt: "read only",
      dangerouslySkipPermissions: true,
    });
    expect(command.process!.args).not.toContain("--max-ai-credits");
    expect(command.command).not.toContain("undefined");
    expect(command.process!.args).toContain("--no-ask-user");
    expect(command.process!.args).toContain("apply_patch");
    expect(command.process!.timeoutMs).toBe(2000);
    expect(command.process!.scopedFiles).toEqual(["src/value.txt"]);
    // The output cap is opt-in: omitted controls carry no cap.
    expect(command.process).not.toHaveProperty("maxOutputBytes");
  });
  it("carries an opted-in output cap to the direct process launch", () => {
    const command = copilot("auto", {
      executionControls: copilotExecutionControlsSchema.parse({
        ...controls,
        maxOutputBytes: 65536,
      }),
      fileScopes: ["src/value.txt"],
    }).buildPrintCommand({ prompt: "x", dangerouslySkipPermissions: false });
    expect(command.process).toMatchObject({ maxOutputBytes: 65536 });
  });
  it("generates exact shell-free argv and overrides broad inherited auto-approval", () => {
    const agent = copilot("auto", {
      agent: "devsquad:devsquad.implement",
      pluginDirectory: process.cwd(),
      executionControls: controls,
      fileScopes: ["src/value.txt"],
      env: { COPILOT_ALLOW_ALL: "true", COPILOT_ASSISTED_APPROVAL: "true" },
    });
    const prompt = "quotes ' \" & %PATH% | $(exit) \n next line";
    const command = agent.buildPrintCommand({
      prompt,
      dangerouslySkipPermissions: true,
    });
    expect(command.process).toMatchObject({
      file: "copilot",
      timeoutMs: 2000,
      scopedFiles: ["src/value.txt"],
    });
    const args = command.process!.args;
    expect(command.stdin).toBe(prompt);
    expect(args.slice(0, 4)).toEqual([
      "--output-format",
      "json",
      "--model",
      "auto",
    ]);
    for (const pair of [
      ["--agent", "devsquad:devsquad.implement"],
      ["--plugin-dir", process.cwd()],
      ["--max-ai-credits", "30"],
      ["--max-autopilot-continues", "0"],
      ["--disable-mcp-server", "fixture-mcp"],
      ["--deny-tool", "shell"],
      ["--deny-tool", "url"],
      ["--deny-tool", "memory"],
    ])
      expect(args.join("\0")).toContain(pair.join("\0"));
    expect(args).toContain("--disable-builtin-mcps");
    expect(args).toContain("--sync-session=off");
    expect(args).not.toContain("--allow-all-tools");
    expect(agent.env).toMatchObject({
      COPILOT_ALLOW_ALL: "false",
      COPILOT_ASSISTED_APPROVAL: "false",
      LLMLAB_PYTHON_AUTO_SETUP: "0",
    });
    expect(() =>
      agent.buildInteractiveArgs!({
        prompt,
        dangerouslySkipPermissions: false,
      }),
    ).toThrow(/non-interactive/);
  });
  it("rejects process-local plugin loading without explicit controls or an absolute path", () => {
    expect(() => copilot("auto", { pluginDirectory: process.cwd() })).toThrow();
    expect(() =>
      copilot("auto", {
        pluginDirectory: "../plugin",
        executionControls: controls,
        fileScopes: ["README.md"],
      }),
    ).toThrow();
  });
  it.each([
    { maxAiCredits: 29 },
    { maxAiCredits: Infinity },
    { timeoutMs: 0 },
    { maxOutputBytes: 1023 },
    { maxOutputBytes: 1.5 },
    { maxOutputBytes: 1_073_741_825 },
    { maxAutopilotContinues: -1 },
    { profile: "unrestricted" },
    { disabledMcpServers: ["same", "same"] },
    { availableTools: ["shell"] },
  ])("rejects invalid/unsupported controls %j", (change) => {
    expect(() =>
      copilotExecutionControlsSchema.parse({ ...controls, ...change }),
    ).toThrow();
    const config = defaultWorkspaceConfiguration();
    expect(() =>
      parseWorkspaceConfiguration({
        ...config,
        runtime: {
          ...config.runtime,
          executionControls: { ...controls, ...change },
        },
      }),
    ).toThrow();
  });
  it.each([
    "../escape",
    "/absolute",
    "C:\\absolute",
    ".git/config",
    "src/**",
    "src/value)",
    "src/{one,two}",
  ])("rejects nonliteral or escaping scope %s", (scope) => {
    expect(() =>
      copilot("auto", { executionControls: controls, fileScopes: [scope] }),
    ).toThrow();
  });
  it("never downgrades unsupported backend controls to a shell", async () => {
    const exec = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const sandbox = makeSandboxFromHandle({
      worktreePath: process.cwd(),
      exec,
      interactiveExec: async () => ({ exitCode: 0 }),
      close: async () => {},
    });
    await expect(
      Effect.runPromise(
        sandbox.exec("must not execute", {
          process: { file: process.execPath, args: [], timeoutMs: 1000 },
        }),
      ),
    ).rejects.toThrow(/does not support bounded direct/);
    expect(exec).not.toHaveBeenCalled();
  });
  it("transports exact special argv and derives absolute task approvals in the real host runner", async () => {
    const cwd = folder();
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "value.txt"), "fixture");
    const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
    const special = "a ' \" & %PATH% | $(exit)\nline";
    const result = await handle.execFile!(
      process.execPath,
      ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", special],
      {
        signal: new AbortController().signal,
        timeoutMs: 3000,
        scopedFiles: ["src/value.txt"],
      },
    );
    const args = JSON.parse(result.stdout);
    expect(args).toEqual([
      special,
      ...(process.platform === "win32"
        ? ["--add-dir", path.toNamespacedPath(fs.realpathSync.native(cwd))]
        : []),
      "--allow-tool",
      `read(${path.join(fs.realpathSync.native(cwd), "src", "value.txt")})`,
      "--allow-tool",
      `write(${path.join(fs.realpathSync.native(cwd), "src", "value.txt")})`,
    ]);
    await handle.close();
  }, 20000);
  it.skipIf(process.platform !== "win32")(
    "admits only the same worktree namespace for Windows reads beyond MAX_PATH",
    async () => {
      const cwd = path.join(folder(), "nested".repeat(20));
      fs.mkdirSync(cwd);
      const scope = `${"evidence".repeat(10)}.txt`;
      const target = path.join(cwd, scope);
      expect(target.length).toBeGreaterThan(260);
      fs.writeFileSync(target, "fixture");
      const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
      try {
        const result = await handle.execFile!(
          process.execPath,
          ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--"],
          {
            signal: new AbortController().signal,
            timeoutMs: 3000,
            scopedFiles: [scope],
          },
        );
        const canonical = fs.realpathSync.native(cwd);
        const alias = path.toNamespacedPath(canonical);
        expect(fs.realpathSync.native(alias)).toBe(canonical);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual([
          "--add-dir",
          alias,
          "--allow-tool",
          `read(${path.join(canonical, scope)})`,
          "--allow-tool",
          `write(${path.join(canonical, scope)})`,
        ]);
      } finally {
        await handle.close();
      }
    },
  );
  it.each([32766, 32768, 131073])(
    "pipes %i characters exactly across command-size boundaries without prompt argv",
    async (length) => {
      const cwd = folder();
      const prompt =
        "x".repeat(length) + "'\"\\ %PATH% | $(exit)\r\n\u03bb\ud83e\uddea\n";
      const command = copilot("fixture-model", {
        executionControls: controls,
        fileScopes: ["evidence.txt"],
        readOnly: true,
      }).buildPrintCommand({ prompt, dangerouslySkipPermissions: false });
      expect(command.process!.args).not.toContain(prompt);
      expect(command.command.length).toBeLessThan(2000);
      const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
      try {
        if (process.platform === "win32" && length === 32768)
          await expect(
            handle.execFile!(process.execPath, ["-e", "", prompt], {
              signal: new AbortController().signal,
              timeoutMs: 2000,
            }),
          ).rejects.toThrow(/ENAMETOOLONG/);
        const result = await handle.execFile!(
          process.execPath,
          [
            "-e",
            'let chunks=[];process.stdin.on("data",x=>chunks.push(x));process.stdin.on("end",()=>console.log(require("node:crypto").createHash("sha256").update(Buffer.concat(chunks)).digest("hex")));',
            "--",
            ...command.process!.args,
          ],
          {
            signal: new AbortController().signal,
            timeoutMs: 3000,
            stdin: command.stdin,
            scopedFiles: command.process!.scopedFiles,
          },
        );
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe(
          createHash("sha256").update(prompt, "utf8").digest("hex"),
        );
      } finally {
        await handle.close();
      }
    },
    // Each Windows launch compiles the Job Object launcher before the worker starts.
    20000,
  );
  it("reports closed stdin without an unhandled pipe error or retained process", async () => {
    const handle = await noSandbox().create({
      worktreePath: folder(),
      env: {},
    });
    try {
      await expect(
        handle.execFile!(process.execPath, ["-e", "process.exit(2)"], {
          signal: new AbortController().signal,
          timeoutMs: 5000,
          stdin: "x".repeat(4 * 1024 * 1024),
        }),
      ).rejects.toThrow(/stdin failed/);
    } finally {
      await handle.close();
    }
  }, 20000);
  it("kills the owned process tree on an actual deadline", async () => {
    const cwd = folder();
    const childPid = path.join(cwd, "child.pid");
    const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
    const script = `const {spawn}=require("node:child_process");const fs=require("node:fs");const p=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"});fs.writeFileSync(${JSON.stringify(childPid)},String(p.pid));console.log("ready");setInterval(()=>{},1000);`;
    await expect(
      handle.execFile!(process.execPath, ["-e", script], {
        signal: new AbortController().signal,
        timeoutMs: 1200,
      }),
    ).rejects.toThrow(/deadline|canceled/);
    const pid = Number(fs.readFileSync(childPid, "utf8"));
    // Killing the process group does not synchronously reap an orphaned child.
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (error) {
            if (
              error instanceof Error &&
              "code" in error &&
              error.code === "ESRCH"
            )
              return false;
            throw error;
          }
        },
        { timeout: 5000 },
      )
      .toBe(false);
    await handle.close();
  }, 15000);
  it("keeps unbounded output unchanged when no output cap is configured", async () => {
    const handle = await noSandbox().create({
      worktreePath: folder(),
      env: {},
    });
    try {
      const script = `const s="y".repeat(1023)+"\\n";for(let i=0;i<300;i++){process.stdout.write(s);process.stderr.write(s);}`;
      const result = await handle.execFile!(process.execPath, ["-e", script], {
        signal: new AbortController().signal,
        timeoutMs: 15000,
      });
      expect(result.exitCode).toBe(0);
    } finally {
      await handle.close();
    }
  }, 20000);
  it("fails closed and terminates the owned tree when an opted-in output cap is exceeded", async () => {
    const cwd = folder();
    const childPid = path.join(cwd, "child.pid");
    const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
    const script = `const {spawn}=require("node:child_process");const fs=require("node:fs");const p=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",detached:true});fs.writeFileSync(${JSON.stringify(childPid)},String(p.pid));const s="z".repeat(8191)+"\\n";setInterval(()=>process.stderr.write(s),5);`;
    try {
      await expect(
        handle.execFile!(process.execPath, ["-e", script], {
          signal: new AbortController().signal,
          timeoutMs: 15000,
          maxOutputBytes: 65536,
        }),
      ).rejects.toThrow(
        "Direct process output limit exceeded; outcome is unknown",
      );
    } finally {
      await handle.close();
    }
    if (process.platform !== "win32") return;
    // Only the Windows Job Object path also retires detached descendants.
    const pid = Number(fs.readFileSync(childPid, "utf8"));
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (error) {
            if (
              error instanceof Error &&
              "code" in error &&
              error.code === "ESRCH"
            )
              return false;
            throw error;
          }
        },
        { timeout: 5000 },
      )
      .toBe(false);
  }, 30000);
  it("kills the owned parent and grandchild on caller abort, not the deadline", async () => {
    const cwd = folder();
    const parentPid = path.join(cwd, "parent.pid");
    const childPid = path.join(cwd, "child.pid");
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH")
          return false;
        throw error;
      }
    };
    const recorded = () =>
      [parentPid, childPid]
        .filter((file) => fs.existsSync(file))
        .map((file) => Number(fs.readFileSync(file, "utf8")))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
    // PIDs are captured before abort so cleanup never depends on the temp
    // folder, which afterEach removes.
    const owned: number[] = [];
    let aliveAtReady: boolean[] = [];
    let confirmed = false;
    const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
    // On Windows a non-detached Node grandchild dies with its parent's job, so
    // only a detached one survives a parent-only kill and needs the tree kill.
    // On POSIX it stays in the owned process group that cancellation targets.
    // Ignored stdio lets the run settle even if the grandchild leaks.
    const script = `const {spawn}=require("node:child_process");const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(parentPid)},String(process.pid));const p=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",detached:process.platform==="win32"});fs.writeFileSync(${JSON.stringify(childPid)},String(p.pid));console.log("ready");setInterval(()=>{},1000);`;
    const controller = new AbortController();
    const bounded = <T>(promise: Promise<T>, ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      return Promise.race([
        promise,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };
    try {
      // Liveness is sampled when execFile settles, so cleanup completing
      // only after rejection is not accepted.
      const settled = handle.execFile!(process.execPath, ["-e", script], {
        signal: controller.signal,
        // The deadline fallback is longer than the settle bound below, so only
        // the caller abort can produce a passing result.
        timeoutMs: 20_000,
        onLine: (line) => {
          if (line !== "ready") return;
          owned.push(...recorded());
          aliveAtReady = owned.map(alive);
          controller.abort(new Error("fixture caller cancellation"));
        },
      }).then(
        () => ({ error: undefined as unknown, live: owned.filter(alive) }),
        (error: unknown) => ({ error, live: owned.filter(alive) }),
      );
      const outcome = await bounded(settled, 10_000);
      expect(
        outcome,
        "execFile did not settle after caller abort",
      ).toBeDefined();
      expect(controller.signal.reason).toEqual(
        new Error("fixture caller cancellation"),
      );
      expect(outcome!.error).toBeInstanceOf(Error);
      expect((outcome!.error as Error).message).toMatch(/canceled/);
      expect(new Set(owned).size).toBe(2);
      expect(aliveAtReady).toEqual([true, true]);
      if (process.platform === "win32") {
        expect(outcome!.live).toEqual([]);
      } else {
        // The direct child is reaped before close; the killed orphan may stay
        // a zombie until init reaps it, as in the deadline case above.
        expect(outcome!.live).not.toContain(owned[0]);
        await expect
          .poll(() => alive(owned[1]!), { timeout: 2000 })
          .toBe(false);
      }
      // Both owned PIDs are confirmed dead; a reused PID must not be killed.
      confirmed = true;
    } finally {
      try {
        let fallback: number[] = confirmed ? [] : owned;
        try {
          if (!confirmed) fallback = [...new Set([...owned, ...recorded()])];
        } catch {
          // Cleanup still uses the PIDs captured before abort.
        }
        for (const pid of fallback) {
          try {
            if (alive(pid)) process.kill(pid, "SIGKILL");
          } catch {
            // Best effort: try the remaining owned PIDs and close the handle.
          }
        }
      } finally {
        const closing = handle.close();
        closing.catch(() => undefined);
        await bounded(closing, 5_000);
      }
    }
  }, 30_000);
  describe.skipIf(process.platform !== "win32")(
    "Windows Job Object containment",
    () => {
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ESRCH"
          )
            return false;
          throw error;
        }
      };
      const spawnDetached = (pidFile: string) =>
        `const c=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",detached:true});c.unref();require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));`;
      // A confirmed-dead PID may be reused, so cleanup never touches it again.
      const confirmedDead = new Set<string>();
      const expectDead = (pidFile: string) => {
        expect(alive(Number(fs.readFileSync(pidFile, "utf8")))).toBe(false);
        confirmedDead.add(pidFile);
      };
      const killRecorded = (pidFile: string) => {
        if (confirmedDead.has(pidFile) || !fs.existsSync(pidFile)) return;
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        try {
          if (alive(pid)) process.kill(pid, "SIGKILL");
        } catch {
          // Best effort cleanup only after a failed assertion.
        }
      };

      it("preserves the worker exit code when no descendant survives", async () => {
        const handle = await noSandbox().create({
          worktreePath: folder(),
          env: {},
        });
        try {
          const result = await handle.execFile!(
            process.execPath,
            ["-e", "process.exit(7)"],
            { signal: new AbortController().signal, timeoutMs: 10000 },
          );
          expect(result.exitCode).toBe(7);
        } finally {
          await handle.close();
        }
      }, 20000);

      it("terminates and reports a descendant that outlives a normal worker exit", async () => {
        const cwd = folder();
        const pidFile = path.join(cwd, "survivor.pid");
        const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
        try {
          await expect(
            handle.execFile!(process.execPath, ["-e", spawnDetached(pidFile)], {
              signal: new AbortController().signal,
              timeoutMs: 10000,
            }),
          ).rejects.toThrow(/outlived the worker.*outcome is unknown/);
          // Verified before settlement, not eventually.
          expectDead(pidFile);
        } finally {
          killRecorded(pidFile);
          await handle.close();
        }
      }, 20000);

      it.each(["cancel", "deadline"] as const)(
        "leaves a process outside the job running when members end on %s",
        async (ending) => {
          const cwd = folder();
          const pidFile = path.join(cwd, "member.pid");
          const beats = path.join(cwd, "bystander.beats");
          // A test-owned process outside the worker's job, never a real one.
          const bystander = spawn(
            process.execPath,
            [
              "-e",
              `setInterval(()=>require("node:fs").appendFileSync(${JSON.stringify(beats)},"b"),50)`,
            ],
            { stdio: "ignore", windowsHide: true },
          );
          const handle = await noSandbox().create({
            worktreePath: cwd,
            env: {},
          });
          const controller = new AbortController();
          try {
            await expect
              .poll(() => fs.existsSync(beats), { timeout: 10000 })
              .toBe(true);
            await expect(
              handle.execFile!(
                process.execPath,
                [
                  "-e",
                  `${spawnDetached(pidFile)}console.log("ready");setInterval(()=>{},1000);`,
                ],
                {
                  signal: controller.signal,
                  timeoutMs: ending === "deadline" ? 5000 : 20000,
                  onLine: (line) => {
                    if (line === "ready" && ending === "cancel")
                      controller.abort();
                  },
                },
              ),
            ).rejects.toThrow(/canceled or deadline exceeded/);
            expect(controller.signal.aborted).toBe(ending === "cancel");
            expectDead(pidFile);
            expect(alive(bystander.pid!)).toBe(true);
            const seen = fs.readFileSync(beats, "utf8").length;
            await expect
              .poll(() => fs.readFileSync(beats, "utf8").length, {
                timeout: 5000,
              })
              .toBeGreaterThan(seen);
          } finally {
            killRecorded(pidFile);
            if (bystander.exitCode === null && bystander.signalCode === null) {
              const exited = new Promise((resolve) =>
                bystander.once("exit", resolve),
              );
              bystander.kill();
              await exited;
            }
            await handle.close();
          }
        },
        40000,
      );

      it("kills an unresponsive launcher's tree on the fallback, leaves outside processes running, and claims no outcome", async () => {
        const cwd = folder();
        const pidFile = path.join(cwd, "tree.pids");
        const beats = path.join(cwd, "bystander.beats");
        const bystander = spawn(
          process.execPath,
          [
            "-e",
            `setInterval(()=>require("node:fs").appendFileSync(${JSON.stringify(beats)},"b"),50)`,
          ],
          { stdio: "ignore", windowsHide: true },
        );
        const defaults = { ...windowsJobTermination };
        // The launcher never receives the termination request, so only the
        // host's fallback can end it.
        windowsJobTermination.endControl = () => undefined;
        windowsJobTermination.fallbackMs = 1000;
        const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
        const controller = new AbortController();
        let tree: number[] = [];
        // A PID observed dead may be reused, so cleanup never touches it.
        const seenDead = new Set<number>();
        const gone = (pid: number) => {
          if (seenDead.has(pid)) return true;
          if (alive(pid)) return false;
          seenDead.add(pid);
          return true;
        };
        // Bounded below the test timeout so the seam is always restored even
        // if the fallback regresses and the run never settles.
        const bounded = <T>(promise: Promise<T>, ms: number) => {
          let timer: NodeJS.Timeout | undefined;
          return Promise.race([
            promise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("fallback did not settle the run")),
                ms,
              );
            }),
          ]).finally(() => clearTimeout(timer));
        };
        try {
          await expect
            .poll(() => fs.existsSync(beats), { timeout: 10000 })
            .toBe(true);
          const script = `const g=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",detached:true});g.unref();require("node:fs").writeFileSync(${JSON.stringify(pidFile)},[process.ppid,process.pid,g.pid].join(" "));console.log("ready");setInterval(()=>{},1000);`;
          await expect(
            bounded(
              handle.execFile!(process.execPath, ["-e", script], {
                signal: controller.signal,
                timeoutMs: 60000,
                onLine: (line) => {
                  if (line !== "ready") return;
                  tree = fs
                    .readFileSync(pidFile, "utf8")
                    .split(" ")
                    .map(Number);
                  controller.abort();
                },
              }),
              30000,
            ),
          ).rejects.toThrow("Owned process-tree termination failed");
          expect(tree).toHaveLength(3);
          // The worker's parent is the launcher host, never this test process.
          expect(tree[0]).not.toBe(process.pid);
          await expect
            .poll(() => tree.every(gone), { timeout: 10000 })
            .toBe(true);
          expect(alive(bystander.pid!)).toBe(true);
          const seen = fs.readFileSync(beats, "utf8").length;
          await expect
            .poll(() => fs.readFileSync(beats, "utf8").length, {
              timeout: 5000,
            })
            .toBeGreaterThan(seen);
        } finally {
          Object.assign(windowsJobTermination, defaults);
          // Killing a surviving launcher first closes the job on its members.
          for (const pid of tree) {
            try {
              if (!gone(pid)) process.kill(pid, "SIGKILL");
            } catch {
              // Best effort cleanup only after a failed assertion.
            }
          }
          if (bystander.exitCode === null && bystander.signalCode === null) {
            const exited = new Promise((resolve) =>
              bystander.once("exit", resolve),
            );
            bystander.kill();
            await exited;
          }
          await bounded(handle.close(), 10000).catch(() => undefined);
        }
      }, 60000);

      it("terminates an orphan whose intermediate parent already exited", async () => {
        const cwd = folder();
        const pidFile = path.join(cwd, "orphan.pid");
        const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
        const controller = new AbortController();
        const script = `const i=require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(spawnDetached(pidFile))}],{stdio:"ignore"});i.on("exit",()=>{console.log("ready");setInterval(()=>{},1000)});`;
        try {
          await expect(
            handle.execFile!(process.execPath, ["-e", script], {
              signal: controller.signal,
              timeoutMs: 20000,
              onLine: (line) => {
                if (line === "ready") controller.abort();
              },
            }),
          ).rejects.toThrow(/canceled/);
          expectDead(pidFile);
        } finally {
          killRecorded(pidFile);
          await handle.close();
        }
      }, 30000);

      it("runs under a scrubbed environment and gives the worker exactly that environment", async () => {
        const env = Object.fromEntries(
          Object.keys(process.env).map((name) => [name, ""]),
        );
        for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP"])
          if (process.env[name] !== undefined) env[name] = process.env[name]!;
        env.SANDCASTLE_FIXTURE_MARK = "a=b c";
        const handle = await noSandbox().create({
          worktreePath: folder(),
          env,
        });
        try {
          const result = await handle.execFile!(
            process.execPath,
            [
              "-e",
              "console.log(JSON.stringify([process.env.USERPROFILE,process.env.SANDCASTLE_FIXTURE_MARK,process.env.SystemRoot]))",
            ],
            { signal: new AbortController().signal, timeoutMs: 10000 },
          );
          expect(result.exitCode, result.stderr).toBe(0);
          expect(JSON.parse(result.stdout)).toEqual([
            "",
            "a=b c",
            process.env.SystemRoot,
          ]);
        } finally {
          await handle.close();
        }
      }, 20000);

      it("refuses batch targets like Node instead of running them through cmd.exe", async () => {
        const cwd = folder();
        const marker = path.join(cwd, "injected");
        const tool = path.join(cwd, "tool.cmd");
        fs.writeFileSync(tool, `@echo off\r\necho ran> "${marker}"\r\n`);
        const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
        try {
          await expect(
            handle.execFile!(tool, ["x & echo injected"], {
              signal: new AbortController().signal,
              timeoutMs: 5000,
            }),
          ).rejects.toThrow(/EINVAL/);
          expect(fs.existsSync(marker)).toBe(false);
        } finally {
          await handle.close();
        }
      }, 20000);

      it("fails closed before launch when the containment host is missing", async () => {
        const cwd = folder();
        const marker = path.join(cwd, "must-not-run");
        const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
        const systemRoot = process.env.SystemRoot;
        vi.stubEnv("SystemRoot", folder());
        try {
          await expect(
            handle.execFile!(
              process.execPath,
              [
                "-e",
                `require("node:fs").writeFileSync(${JSON.stringify(marker)},"")`,
              ],
              { signal: new AbortController().signal, timeoutMs: 5000 },
            ),
          ).rejects.toThrow(/ENOENT/);
          expect(fs.existsSync(marker)).toBe(false);
        } finally {
          vi.unstubAllEnvs();
          expect(process.env.SystemRoot).toBe(systemRoot);
          await handle.close();
        }
      });
    },
  );
  it("rejects unrepresentable root approvals before spawning", async () => {
    const cwd = path.join(folder(), "root (not a literal rule)");
    fs.mkdirSync(cwd);
    const marker = path.join(cwd, "must-not-run");
    const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
    await expect(
      handle.execFile!(
        process.execPath,
        [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)},"wrong")`,
        ],
        {
          signal: new AbortController().signal,
          timeoutMs: 2000,
          scopedFiles: ["src/value.txt"],
        },
      ),
    ).rejects.toThrow(/literal tool approvals/);
    expect(fs.existsSync(marker)).toBe(false);
    await handle.close();
  });
  it("cancels actual direct execution through the Effect runner and awaits cleanup", async () => {
    const cwd = folder();
    const handle = await noSandbox().create({ worktreePath: cwd, env: {} });
    const sandbox = makeSandboxFromHandle(handle);
    let pid = 0;
    const controller = new AbortController();
    const result = Effect.runPromise(
      sandbox.exec("unused shell", {
        process: {
          file: process.execPath,
          args: ["-e", "console.log(process.pid);setInterval(()=>{},1000)"],
          timeoutMs: 10000,
        },
        onLine: (line) => {
          pid = Number(line);
          controller.abort();
        },
      }),
      { signal: controller.signal },
    );
    await expect(result).rejects.toThrow();
    await handle.close();
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 15000);
});
