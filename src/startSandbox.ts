import { Effect } from "effect";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  ContainerStartTimeoutError,
  CopyToWorktreeTimeoutError,
  SyncError,
  SyncInTimeoutError,
  WorktreeError,
  withTimeout,
  type DockerError,
} from "./errors.js";
import type {
  SandboxProvider,
  BindMountSandboxProvider,
  BindMountSandboxHandle,
  IsolatedSandboxProvider,
  IsolatedSandboxHandle,
  NoSandboxProvider,
  NoSandboxHandle,
} from "./SandboxProvider.js";
import {
  type SandboxService,
  type MountEntry,
  makeSandboxFromHandle,
  SANDBOX_REPO_DIR,
} from "./SandboxFactory.js";
import { syncIn } from "./syncIn.js";
import { normalizeMounts } from "./mountUtils.js";

export interface StartSandboxBindMountOptions {
  provider: BindMountSandboxProvider;
  hostRepoDir: string;
  env: Record<string, string>;
  worktreeOrRepoPath: string;
  gitMounts: MountEntry[];
  repoDir: string;
  copyPaths?: undefined;
}

export interface StartSandboxIsolatedOptions {
  provider: IsolatedSandboxProvider;
  hostRepoDir: string;
  env: Record<string, string>;
  worktreeOrRepoPath?: undefined;
  gitMounts?: undefined;
  repoDir?: undefined;
  copyPaths?: string[];
}

export interface StartSandboxNoSandboxOptions {
  provider: NoSandboxProvider;
  hostRepoDir: string;
  env: Record<string, string>;
  /** Host-side worktree path the agent will run in. Equal to hostRepoDir in head mode. */
  worktreeOrRepoPath: string;
  gitMounts?: undefined;
  repoDir?: undefined;
  copyPaths?: undefined;
}

export type StartSandboxOptions =
  | StartSandboxBindMountOptions
  | StartSandboxIsolatedOptions
  | StartSandboxNoSandboxOptions;

export interface StartSandboxResult {
  handle: BindMountSandboxHandle | IsolatedSandboxHandle | NoSandboxHandle;
  sandbox: SandboxService;
  worktreePath: string;
}

const CONTAINER_START_TIMEOUT_MS = 120_000;
const SYNC_IN_TIMEOUT_MS = 120_000;
export const COPY_PATHS_TIMEOUT_MS = 120_000;

/**
 * Start a sandbox by dispatching on `provider.tag`.
 *
 * - `"bind-mount"`: creates mounts and delegates to the provider's `create()`.
 * - `"isolated"`: creates handle, syncs host repo via git bundle, then copies
 *   optional `copyPaths` via `handle.copyIn()`.
 *
 * Returns the handle, a `SandboxService` layer, and the worktree path.
 */
export const startSandbox = (
  options: StartSandboxOptions,
): Effect.Effect<
  StartSandboxResult,
  | DockerError
  | WorktreeError
  | SyncError
  | ContainerStartTimeoutError
  | SyncInTimeoutError
  | CopyToWorktreeTimeoutError
> => {
  if (options.provider.tag === "bind-mount") {
    return startBindMountSandbox(options as StartSandboxBindMountOptions);
  }
  if (options.provider.tag === "none") {
    return startNoSandbox(options as StartSandboxNoSandboxOptions);
  }
  return startIsolatedSandbox(options as StartSandboxIsolatedOptions);
};

const startNoSandbox = (
  options: StartSandboxNoSandboxOptions,
): Effect.Effect<StartSandboxResult, WorktreeError> =>
  Effect.tryPromise({
    try: () =>
      options.provider.create({
        worktreePath: options.worktreeOrRepoPath,
        env: options.env,
      }),
    catch: (e) =>
      new WorktreeError({
        message: `Provider '${options.provider.name}' create failed: ${e instanceof Error ? e.message : String(e)}`,
      }),
  }).pipe(
    Effect.map((handle) => ({
      handle,
      sandbox: makeSandboxFromHandle(handle),
      worktreePath: handle.worktreePath,
    })),
  );

const startBindMountSandbox = (
  options: StartSandboxBindMountOptions,
): Effect.Effect<
  StartSandboxResult,
  DockerError | WorktreeError | ContainerStartTimeoutError
> =>
  checkBindMountLineEndings(options.worktreeOrRepoPath).pipe(
    Effect.zipRight(
      Effect.tryPromise({
        try: () => {
          const rawMounts = [
            {
              hostPath: options.worktreeOrRepoPath,
              sandboxPath: options.repoDir,
            },
            ...options.gitMounts,
          ];
          const mounts = normalizeMounts(
            rawMounts,
            options.worktreeOrRepoPath,
            SANDBOX_REPO_DIR,
          );
          const worktreePath =
            process.platform === "win32"
              ? options.worktreeOrRepoPath.replace(/\\/g, "/")
              : options.worktreeOrRepoPath;
          return options.provider.create({
            worktreePath,
            hostRepoPath: options.hostRepoDir,
            mounts,
            env: options.env,
          });
        },
        catch: (e) =>
          new WorktreeError({
            message: `Provider '${options.provider.name}' create failed: ${e instanceof Error ? e.message : String(e)}`,
          }),
      }),
    ),
    Effect.map((handle) => ({
      handle,
      sandbox: makeSandboxFromHandle(handle),
      worktreePath: handle.worktreePath,
    })),
    withTimeout(
      CONTAINER_START_TIMEOUT_MS,
      () =>
        new ContainerStartTimeoutError({
          message: `Sandbox container start timed out after ${CONTAINER_START_TIMEOUT_MS}ms`,
          timeoutMs: CONTAINER_START_TIMEOUT_MS,
        }),
    ),
  );

const checkBindMountLineEndings = (worktreePath: string) =>
  process.platform !== "win32"
    ? Effect.void
    : Effect.tryPromise({
        try: async (signal) => {
          try {
            await stat(join(worktreePath, ".git"));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
          }

          const path = await new Promise<string | undefined>(
            (resolve, reject) => {
              // External host attributes are not guaranteed to reach the worker.
              const git = spawn(
                "git",
                ["-c", "core.attributesFile=NUL", "ls-files", "--eol", "-z"],
                {
                  cwd: worktreePath,
                  env: { ...process.env, GIT_ATTR_NOSYSTEM: "1" },
                  signal,
                  windowsHide: true,
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let pending = "";
              let mismatch: string | undefined;
              let stderr = "";
              git.stdout.setEncoding("utf8").on("data", (chunk: string) => {
                if (mismatch !== undefined) return;
                const entries = (pending + chunk).split("\0");
                pending = entries.pop() ?? "";
                for (const entry of entries) {
                  const match = /^i\/lf +w\/crlf +attr\/ *\t([\s\S]+)$/.exec(
                    entry,
                  );
                  if (match) {
                    mismatch = match[1];
                    break;
                  }
                }
              });
              git.stderr.setEncoding("utf8").on("data", (chunk: string) => {
                stderr = (stderr + chunk).slice(-4096);
              });
              git.once("error", reject);
              git.once("close", (code, signal) =>
                code === 0
                  ? resolve(mismatch)
                  : reject(
                      new Error(
                        stderr.trim() || `git exited with ${code ?? signal}`,
                      ),
                    ),
              );
            },
          );
          if (path !== undefined) {
            throw new Error(
              `Tracked file ${JSON.stringify(path)} has CRLF in the checkout but LF in Git, with no text/EOL attribute. ` +
                "Linux Git can report it as modified. Set core.autocrlf=false in this repository and recreate the checkout after saving any local changes, " +
                "or define an explicit text/EOL policy in .gitattributes.",
            );
          }
        },
        catch: (error) =>
          new WorktreeError({
            message: `Windows bind-mount Git preflight failed for ${JSON.stringify(worktreePath)}: ${error instanceof Error ? error.message : String(error)}`,
          }),
      });

const startIsolatedSandbox = (
  options: StartSandboxIsolatedOptions,
): Effect.Effect<
  StartSandboxResult,
  | DockerError
  | WorktreeError
  | SyncError
  | ContainerStartTimeoutError
  | SyncInTimeoutError
  | CopyToWorktreeTimeoutError
> =>
  Effect.gen(function* () {
    const handle = yield* Effect.tryPromise({
      try: () => options.provider.create({ env: options.env }),
      catch: (e) =>
        new WorktreeError({
          message: `Isolated provider '${options.provider.name}' setup failed: ${e instanceof Error ? e.message : String(e)}`,
        }),
    }).pipe(
      withTimeout(
        CONTAINER_START_TIMEOUT_MS,
        () =>
          new ContainerStartTimeoutError({
            message: `Isolated sandbox container start timed out after ${CONTAINER_START_TIMEOUT_MS}ms`,
            timeoutMs: CONTAINER_START_TIMEOUT_MS,
          }),
      ),
    );

    yield* syncIn(options.hostRepoDir, handle).pipe(
      withTimeout(
        SYNC_IN_TIMEOUT_MS,
        () =>
          new SyncInTimeoutError({
            message: `Sync-in timed out after ${SYNC_IN_TIMEOUT_MS}ms`,
            timeoutMs: SYNC_IN_TIMEOUT_MS,
          }),
      ),
    );

    if (options.copyPaths && options.copyPaths.length > 0) {
      const pathsToCopy = options.copyPaths;
      yield* Effect.gen(function* () {
        for (const relativePath of pathsToCopy) {
          const hostPath = join(options.hostRepoDir, relativePath);
          if (!existsSync(hostPath)) {
            continue;
          }
          // Sandbox-side path: Linux container, must use POSIX separators
          // regardless of host platform.
          const sandboxPath = posix.join(handle.worktreePath, relativePath);
          yield* Effect.tryPromise({
            try: () => handle.copyIn(hostPath, sandboxPath),
            catch: (e) =>
              new WorktreeError({
                message: `Failed to copy ${relativePath} into sandbox: ${e instanceof Error ? e.message : String(e)}`,
              }),
          });
        }
      }).pipe(
        withTimeout(
          COPY_PATHS_TIMEOUT_MS,
          () =>
            new CopyToWorktreeTimeoutError({
              message: `Copying paths to worktree timed out after ${COPY_PATHS_TIMEOUT_MS}ms`,
              timeoutMs: COPY_PATHS_TIMEOUT_MS,
              paths: pathsToCopy,
            }),
        ),
      );
    }

    return {
      handle,
      sandbox: makeSandboxFromHandle(handle),
      worktreePath: handle.worktreePath,
    };
  });
