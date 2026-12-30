/**
 * No-sandbox provider — runs the agent directly on the host with no container isolation.
 *
 * Usage:
 *   import { noSandbox } from "sandcastle/sandboxes/no-sandbox";
 *   await interactive({ agent: claudeCode("claude-opus-4-8"), sandbox: noSandbox() });
 *
 * Accepted by `run()`, `interactive()`, and `createSandbox()`. Skips
 * container isolation entirely — the agent executes on the host. Does not
 * pass `--dangerously-skip-permissions` to the agent — the user manages
 * permissions themselves.
 */

import { spawn, execFile, type StdioOptions } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  access,
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { createInterface } from "node:readline";
import type {
  NoSandboxProvider,
  NoSandboxHandle,
  ExecResult,
  InteractiveExecOptions,
} from "../SandboxProvider.js";
import { BoundedTail, MAX_TAIL_CHARS } from "../boundedTail.js";
import { assertCopilotFileScopes } from "../CopilotExecutionControls.js";
import {
  parseWindowsJobResult,
  takeWindowsJobHost,
  windowsJobHeader,
  windowsJobHost,
  windowsJobLauncher,
  windowsJobTermination,
} from "./windowsJob.js";

export interface NoSandboxOptions {
  /** Environment variables injected by this provider. Merged at launch time. */
  readonly env?: Record<string, string>;
  /**
   * Maximum number of characters of streamed `exec` output retained per stream
   * (stdout and stderr) when an `onLine` callback is supplied (default: 64KiB).
   *
   * Output is delivered live to `onLine` regardless; this only bounds the tail
   * returned in `ExecResult`, preventing a long-running agent's output from
   * overflowing V8's max string length and crashing the run.
   */
  readonly maxOutputTailChars?: number;
}

const windowsTreeTerminator = path.join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "taskkill.exe",
);
export async function assertDirectProcessSupport(): Promise<void> {
  if (!["win32", "linux", "darwin"].includes(process.platform))
    throw new Error(
      "Bounded process-tree execution is unsupported on this platform",
    );
  if (process.platform === "win32") {
    await access(windowsTreeTerminator);
    await access(windowsJobHost());
  }
}

const terminationFailed = "Owned process-tree termination failed";
const outputLimitExceeded =
  "Direct process output limit exceeded; outcome is unknown";
const launcherStartupMs = 60000;

/**
 * Create a no-sandbox provider.
 *
 * The returned provider runs the agent directly on the host. All three
 * branch strategies are supported (head, merge-to-head, branch),
 * defaulting to head.
 */
export const noSandbox = (options?: NoSandboxOptions): NoSandboxProvider => ({
  tag: "none",
  name: "no-sandbox",
  env: options?.env ?? {},
  create: async (createOptions): Promise<NoSandboxHandle> => {
    const worktreePath = createOptions.worktreePath;
    const processEnv = { ...process.env, ...createOptions.env };
    const maxOutputTailChars = options?.maxOutputTailChars ?? MAX_TAIL_CHARS;
    const active = new Map<AbortController, Promise<ExecResult>>();

    const handle: NoSandboxHandle = {
      worktreePath,
      execFile: async (file, args, opts) => {
        opts.signal.throwIfAborted();
        if (!Number.isSafeInteger(opts.timeoutMs) || opts.timeoutMs < 1)
          throw new Error("Direct process timeout must be a positive integer");
        if (
          opts.maxOutputBytes !== undefined &&
          (!Number.isSafeInteger(opts.maxOutputBytes) ||
            opts.maxOutputBytes < 1)
        )
          throw new Error(
            "Direct process output limit must be a positive integer",
          );
        await assertDirectProcessSupport();
        const cwd = opts.cwd ?? worktreePath;
        const argv = [...args];
        if (opts.scopedFiles) {
          assertCopilotFileScopes(opts.scopedFiles);
          const canonical = await realpath(cwd);
          if (/[\u0000-\u001f()*?[\]{}]/.test(canonical))
            throw new Error(
              "Local file root cannot be represented by literal tool approvals",
            );
          // Native Windows reads can canonicalize long paths into this namespace.
          // Admit only an alias of the already accessible working directory.
          if (process.platform === "win32")
            argv.push("--add-dir", path.toNamespacedPath(canonical));
          for (const scope of opts.scopedFiles) {
            let target = canonical;
            let directory = false;
            for (const part of scope.split(/[\\/]/)) {
              target = path.join(target, part);
              try {
                const metadata = await lstat(target);
                if (metadata.isSymbolicLink())
                  throw new Error(
                    "Symbolic links are not supported in local file scopes",
                  );
                directory = metadata.isDirectory();
              } catch (error) {
                if (
                  !(
                    error instanceof Error &&
                    "code" in error &&
                    error.code === "ENOENT"
                  )
                )
                  throw error;
                directory = false;
              }
            }
            for (const kind of ["read", "write"])
              argv.push(
                "--allow-tool",
                `${kind}(${target}${directory ? `${path.sep}**` : ""})`,
              );
          }
        }
        // Native Windows runs the worker inside a verified Job Object.
        const contained = process.platform === "win32";
        const resultDirectory = contained
          ? await mkdtemp(path.join(os.tmpdir(), "sandcastle-job-"))
          : undefined;
        const resultFile =
          resultDirectory && path.join(resultDirectory, "result");
        let launcher: Buffer | undefined;
        try {
          if (contained)
            launcher = await windowsJobLauncher().catch((error: Error) => {
              throw new Error(`Direct process launch failed: ${error.message}`);
            });
          opts.signal.throwIfAborted();
        } catch (error) {
          if (resultDirectory)
            await rm(resultDirectory, { recursive: true, force: true });
          throw error;
        }
        const controller = new AbortController();
        const abort = () => controller.abort(opts.signal.reason);
        opts.signal.addEventListener("abort", abort, { once: true });
        const execution = new Promise<ExecResult>((resolve, reject) => {
          const stdout = new BoundedTail(maxOutputTailChars, "\n");
          const stderr = new BoundedTail(maxOutputTailChars, "");
          // A separate POSIX group permits cancellation of descendants as well as the CLI.
          const proc = contained
            ? takeWindowsJobHost(launcher!)
            : spawn(file, argv, {
                cwd,
                env: processEnv,
                shell: false,
                detached: true,
                stdio: [
                  opts.stdin === undefined ? "ignore" : "pipe",
                  "pipe",
                  "pipe",
                ],
              });
          let canceled = false;
          let inputError: Error | undefined;
          let termination: Promise<void> | undefined;
          const terminate = () => {
            if (canceled) return;
            canceled = true;
            if (proc.pid === undefined) return;
            const pid = proc.pid;
            termination = new Promise<void>((done, fail) => {
              if (contained) {
                // Ending the control stream makes the launcher terminate its
                // job and verify the result. If it cannot answer, killing the
                // launcher closes the job (kill-on-close), and the missing
                // report leaves termination unverified at settlement.
                const fallback = setTimeout(
                  () =>
                    execFile(
                      windowsTreeTerminator,
                      ["/PID", String(pid), "/T", "/F"],
                      { windowsHide: true, timeout: 10000 },
                      () => undefined,
                    ),
                  windowsJobTermination.fallbackMs,
                );
                proc.once("close", () => {
                  clearTimeout(fallback);
                  done();
                });
                windowsJobTermination.endControl(proc.stdin!);
              } else {
                try {
                  process.kill(-pid, "SIGKILL");
                  done();
                } catch (error) {
                  if (
                    error instanceof Error &&
                    "code" in error &&
                    error.code === "ESRCH"
                  )
                    done();
                  else fail(error);
                }
              }
            });
            // Observe rejection immediately; settlement below reports it.
            void termination.catch((error) => {
              cleanup();
              reject(error);
            });
          };
          controller.signal.addEventListener("abort", terminate, {
            once: true,
          });
          const deadline = () =>
            controller.abort(new Error("Direct process deadline exceeded"));
          let timer: NodeJS.Timeout | undefined;
          let startup: NodeJS.Timeout | undefined;
          if (contained) {
            // The process deadline starts when the contained worker exists, not
            // while the launcher compiles; launcher startup has its own bound.
            const started = Date.now();
            const poll = () => {
              access(`${resultFile}.started`).then(
                () => {
                  if (startup === undefined) return;
                  startup = undefined;
                  timer = setTimeout(deadline, opts.timeoutMs);
                },
                () => {
                  if (startup === undefined) return;
                  if (Date.now() - started >= launcherStartupMs)
                    controller.abort(
                      new Error("Direct process launcher startup exceeded"),
                    );
                  else startup = setTimeout(poll, 25);
                },
              );
            };
            startup = setTimeout(poll, 25);
          } else timer = setTimeout(deadline, opts.timeoutMs);
          const cleanup = () => {
            clearTimeout(timer);
            clearTimeout(startup);
            startup = undefined;
            controller.signal.removeEventListener("abort", terminate);
          };
          if (contained) {
            const prompt = Buffer.from(opts.stdin ?? "", "utf8");
            // A launcher that exits early reports through its result file.
            proc.stdin!.on("error", () => undefined);
            proc.stdin!.write(
              windowsJobHeader({
                file,
                args: argv,
                cwd,
                resultFile: resultFile!,
                stdinBytes: prompt.length,
                env: processEnv,
              }),
            );
            proc.stdin!.write(prompt);
          } else if (opts.stdin !== undefined) {
            proc.stdin!.once("error", (error) => {
              inputError = new Error(
                `Direct process stdin failed: ${error.message}`,
              );
              terminate();
            });
            proc.stdin!.end(opts.stdin);
          }
          // Opt-in total output cap: exceeding it terminates the owned tree
          // through the same verified path as a deadline, never completes.
          let outputBytes = 0;
          let outputExceeded = false;
          const countOutput = (bytes: number) => {
            if (opts.maxOutputBytes === undefined || outputExceeded) return;
            outputBytes += bytes;
            if (outputBytes <= opts.maxOutputBytes) return;
            outputExceeded = true;
            controller.abort(new Error(outputLimitExceeded));
          };
          proc.stdout!.on("data", (chunk: Buffer) => countOutput(chunk.length));
          const lines = createInterface({ input: proc.stdout! });
          lines.on("line", (line) => {
            stdout.push(line);
            opts.onLine?.(line);
          });
          proc.stderr!.on("data", (chunk: Buffer) => {
            countOutput(chunk.length);
            stderr.push(chunk.toString());
          });
          proc.once("error", (error) => {
            cleanup();
            reject(new Error(`Direct process launch failed: ${error.message}`));
          });
          proc.once("close", async (code) => {
            cleanup();
            try {
              await termination;
              if (contained) {
                proc.stdin!.destroy();
                const report = parseWindowsJobResult(
                  await readFile(resultFile!, "utf8").catch(() => undefined),
                );
                if (report.kind === "launch-failed")
                  throw new Error(
                    `Direct process launch failed: spawn ${file} ${report.code}`,
                  );
                if (report.kind === "unverified" || !report.verified)
                  throw new Error(terminationFailed);
                if (outputExceeded) throw new Error(outputLimitExceeded);
                if (canceled)
                  throw new Error(
                    "Direct process canceled or deadline exceeded; outcome is unknown",
                  );
                if (report.reason === "stdin")
                  throw new Error(
                    "Direct process stdin failed: the worker closed its input",
                  );
                if (report.survivors > 0)
                  throw new Error(
                    "Owned descendant processes outlived the worker and were terminated; outcome is unknown",
                  );
                resolve({
                  stdout: stdout.toString(),
                  stderr: stderr.toString(),
                  exitCode: report.exitCode,
                });
                return;
              }
              if (inputError) throw inputError;
              if (outputExceeded) throw new Error(outputLimitExceeded);
              if (canceled)
                throw new Error(
                  "Direct process canceled or deadline exceeded; outcome is unknown",
                );
              resolve({
                stdout: stdout.toString(),
                stderr: stderr.toString(),
                exitCode: code ?? 1,
              });
            } catch (error) {
              reject(error);
            }
          });
          if (controller.signal.aborted) terminate();
        });
        active.set(controller, execution);
        try {
          return await execution;
        } finally {
          opts.signal.removeEventListener("abort", abort);
          active.delete(controller);
          if (resultDirectory)
            await rm(resultDirectory, { recursive: true, force: true });
        }
      },

      exec: (
        command: string,
        opts?: {
          onLine?: (line: string) => void;
          cwd?: string;
          sudo?: boolean;
          stdin?: string;
        },
      ): Promise<ExecResult> => {
        // sudo is a no-op for no-sandbox — the user is already on the host
        const cwd = opts?.cwd ?? worktreePath;
        const isWindows = process.platform === "win32";
        // PowerShell and cmd.exe don't ship `sh`, so on Windows route the
        // command string through cmd.exe instead. `/d` skips AutoRun, `/s`
        // preserves the quoted command verbatim, `/c` runs it and exits.
        // `windowsVerbatimArguments` keeps Node from re-quoting our args.
        const shellCmd = isWindows ? "cmd.exe" : "sh";
        const shellArgs = isWindows
          ? ["/d", "/s", "/c", command]
          : ["-c", command];

        return new Promise((resolve, reject) => {
          const proc = spawn(shellCmd, shellArgs, {
            cwd,
            env: processEnv,
            stdio: [
              opts?.stdin !== undefined ? "pipe" : "ignore",
              "pipe",
              "pipe",
            ],
            windowsVerbatimArguments: isWindows,
          });

          if (opts?.stdin !== undefined) {
            proc.stdin!.write(opts.stdin);
            proc.stdin!.end();
          }

          proc.on("error", (error) => {
            reject(new Error(`exec failed: ${error.message}`));
          });

          if (opts?.onLine) {
            const onLine = opts.onLine;
            const stdoutTail = new BoundedTail(maxOutputTailChars, "\n");
            const stderrTail = new BoundedTail(maxOutputTailChars, "");
            const rl = createInterface({ input: proc.stdout! });
            rl.on("line", (line) => {
              stdoutTail.push(line);
              onLine(line);
            });
            proc.stderr!.on("data", (chunk: Buffer) => {
              stderrTail.push(chunk.toString());
            });
            proc.on("close", (code) => {
              resolve({
                stdout: stdoutTail.toString(),
                stderr: stderrTail.toString(),
                exitCode: code ?? 0,
              });
            });
          } else {
            const stdoutChunks: string[] = [];
            const stderrChunks: string[] = [];
            proc.stdout!.on("data", (chunk: Buffer) => {
              stdoutChunks.push(chunk.toString());
            });
            proc.stderr!.on("data", (chunk: Buffer) => {
              stderrChunks.push(chunk.toString());
            });
            proc.on("close", (code) => {
              resolve({
                stdout: stdoutChunks.join(""),
                stderr: stderrChunks.join(""),
                exitCode: code ?? 0,
              });
            });
          }
        });
      },

      interactiveExec: (
        args: string[],
        opts: InteractiveExecOptions,
      ): Promise<{ exitCode: number }> => {
        return new Promise((resolve, reject) => {
          const [cmd, ...rest] = args;
          // Agent CLIs on Windows are typically installed as `.cmd`/`.ps1`
          // npm wrappers; bare `spawn("claude", …)` only resolves `.exe`
          // without `shell: true`, so let cmd.exe handle PATHEXT lookup.
          const proc = spawn(cmd!, rest, {
            cwd: opts.cwd ?? worktreePath,
            env: processEnv,
            stdio: [opts.stdin, opts.stdout, opts.stderr] as StdioOptions,
            shell: process.platform === "win32",
          });

          proc.on("error", (error: Error) => {
            reject(new Error(`exec failed: ${error.message}`));
          });

          proc.on("close", (code: number | null) => {
            resolve({ exitCode: code ?? 0 });
          });
        });
      },

      close: async (): Promise<void> => {
        const pending = [...active];
        for (const [controller] of pending) controller.abort();
        const settled = await Promise.allSettled(
          pending.map(([, execution]) => execution),
        );
        if (
          settled.some(
            (result) =>
              result.status === "rejected" &&
              result.reason instanceof Error &&
              result.reason.message === terminationFailed,
          )
        )
          throw new Error(terminationFailed);
      },
    };

    return handle;
  },
});
