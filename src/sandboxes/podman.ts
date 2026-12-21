/**
 * Podman sandbox provider — creates Podman containers with bind-mounts.
 *
 * Usage:
 *   import { podman } from "sandcastle/sandboxes/podman";
 *   await run({ agent: claudeCode("claude-opus-4-8"), sandbox: podman() });
 */

import {
  execFile,
  execFileSync,
  spawn,
  type StdioOptions,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  createBindMountSandboxProvider,
  type SandboxProvider,
  type BindMountCreateOptions,
  type BindMountSandboxHandle,
  type ExecResult,
  type InteractiveExecOptions,
} from "../SandboxProvider.js";
import type { MountConfig } from "../MountConfig.js";
import type { SelinuxLabel } from "../mountUtils.js";
import {
  assertNoContainerEngineSocketMounts,
  assertNoPodmanHostSocketMounts,
  defaultImageName,
  resolveUserMounts,
  formatVolumeMount,
  processFileMountParents,
} from "../mountUtils.js";
import { BoundedTail, MAX_TAIL_CHARS } from "../boundedTail.js";
import { registerShutdown } from "../shutdownRegistry.js";
import {
  createPodmanHostPathMapper,
  parsePodmanHostPathMap,
  PODMAN_HOST_PATH_MAP_ENV,
  type PodmanHostPathMapping,
} from "../PodmanPathMap.js";

export interface PodmanOptions {
  /** Podman image name (default: derived from repo directory name). */
  readonly imageName?: string;
  /**
   * SELinux volume label suffix applied to bind mounts.
   *
   * - `"z"` — shared label (default). No-op on non-SELinux systems.
   * - `"Z"` — private label; only this container can access the mount.
   * - `false` — disable labeling entirely.
   */
  readonly selinuxLabel?: SelinuxLabel;
  /**
   * User namespace mode for rootless Podman.
   *
   * - `"keep-id"` (default) — maps host UID to `containerUid` inside the
   *   container via `--userns=keep-id:uid=N,gid=N`, so both bind-mounted
   *   files and image-built files have correct ownership without chown.
   * - `false` — disable; use for rootful Podman setups.
   */
  readonly userns?: "keep-id" | false;
  /**
   * The UID of the `agent` user inside the container image (default: 1000).
   *
   * Must match the UID set in the Containerfile. Used with `--userns=keep-id`
   * to map the host user to this UID inside the container.
   */
  readonly containerUid?: number;
  /**
   * The GID of the `agent` user inside the container image (default: 1000).
   *
   * Must match the GID set in the Containerfile. Used with `--userns=keep-id`
   * to map the host group to this GID inside the container.
   */
  readonly containerGid?: number;
  /**
   * Additional host directories to bind-mount into the sandbox.
   *
   * Each entry specifies a `hostPath` (tilde-expanded) and `sandboxPath`.
   * If `hostPath` does not exist, sandbox creation fails with a clear error.
   * Mounting a Podman or Docker control socket (or a directory containing a
   * known one, after resolving symlinks) is rejected.
   */
  readonly mounts?: readonly MountConfig[];
  /**
   * Environment variables injected by this provider. Merged at launch time with env resolver and agent provider env.
   *
   * Values are passed to `podman run` through a temporary owner-only
   * `--env-file`, never on the command line.
   */
  readonly env?: Record<string, string>;
  /**
   * Podman network(s) to attach the container to.
   *
   * - `"my-network"` → `--network my-network`
   * - `["net1", "net2"]` → `--network net1 --network net2`
   *
   * When omitted, Podman's default network is used.
   */
  readonly network?: string | readonly string[];
  /**
   * Supplementary groups to add the container user to, via `--group-add`.
   *
   * Accepts group names or numeric GIDs:
   *
   * - `["docker"]` → `--group-add docker`
   * - `[999]` → `--group-add 999`
   * - `["docker", 999]` → `--group-add docker --group-add 999`
   *
   * Podman and Docker control sockets cannot be mounted into a Podman
   * sandbox (see `mounts`). When omitted, no `--group-add` flags are added.
   */
  readonly groups?: readonly (string | number)[];
  /**
   * Host devices to expose to the container, via `--device`.
   *
   * Each entry is a full device spec in `host[:container[:permissions]]` form:
   *
   * - `["/dev/kvm"]` → `--device /dev/kvm`
   * - `["/dev/sda:/dev/xvda:rwm"]` → `--device /dev/sda:/dev/xvda:rwm`
   * - `["/dev/kvm", "/dev/fuse"]` → `--device /dev/kvm --device /dev/fuse`
   *
   * Under rootless Podman, exposing a host device often requires host-side
   * group/permission setup and may interact with `--userns=keep-id`.
   * When omitted, no `--device` flags are added.
   */
  readonly devices?: readonly string[];
  /**
   * Maximum number of characters of streamed `exec` output retained per stream
   * (stdout and stderr) when an `onLine` callback is supplied (default: 64KiB).
   *
   * Output is delivered live to `onLine` regardless; this only bounds the tail
   * returned in `ExecResult`, preventing a long-running agent's output from
   * overflowing V8's max string length and crashing the run.
   */
  readonly maxOutputTailChars?: number;
  /**
   * Limit the CPU resources available to the container, via `--cpus`.
   *
   * Maps directly to `podman run --cpus`. Accepts fractional values:
   *
   * - `2` → `--cpus 2` (at most 2 CPUs)
   * - `1.5` → `--cpus 1.5` (at most 1.5 CPUs)
   *
   * When omitted, no `--cpus` flag is added and the container is unconstrained.
   */
  readonly cpus?: number;
  /**
   * Translate coordinator-visible mount sources to Podman-host paths.
   *
   * Use when this process runs in a container and drives Podman through its
   * API socket, so `-v` sources resolve on the Podman host. Every mount
   * (worktree, Git metadata, temporary files and user mounts) must fall under
   * an entry; unmapped paths are rejected. Longest prefix wins, and existing
   * paths are canonicalized so symlink aliases map to their real location.
   *
   * When omitted, `SANDCASTLE_PODMAN_HOST_PATH_MAP` (a JSON array of the same
   * entries) is used if set; otherwise mount sources are passed unchanged.
   */
  readonly hostPathMap?: readonly PodmanHostPathMapping[];
  /**
   * Extra `--label` key/value pairs for worker containers, for example a
   * workspace scope used by {@link removeStalePodmanWorkers}. Keys under the
   * reserved `io.sandcastle.` prefix are rejected. Every worker also carries
   * `io.sandcastle.managed=true` and this process's `io.sandcastle.instance`.
   */
  readonly labels?: Readonly<Record<string, string>>;
}

/**
 * Create a Podman sandbox provider.
 *
 * The returned provider creates Podman containers with bind-mounts
 * for the worktree and git directories. Calls the `podman` binary
 * on PATH directly. On macOS/Windows, verifies that a Podman Machine
 * is running before container creation.
 */
export const podman = (options?: PodmanOptions): SandboxProvider => {
  const configuredImageName = options?.imageName;
  const selinuxLabel = options?.selinuxLabel ?? "z";
  const userns = options?.userns ?? "keep-id";
  const containerUid = options?.containerUid ?? 1000;
  const containerGid = options?.containerGid ?? 1000;
  const maxOutputTailChars = options?.maxOutputTailChars ?? MAX_TAIL_CHARS;
  const sandboxHomedir = "/home/agent";
  const userMounts = options?.mounts
    ? resolveUserMounts(options.mounts, sandboxHomedir)
    : [];
  // Validate file mounts and collect parent dirs to create at container start.
  // Throws at construction time if any file mount parent is outside sandboxHomedir.
  assertNoContainerEngineSocketMounts(userMounts);
  const hostPathMapEnv = process.env[PODMAN_HOST_PATH_MAP_ENV];
  const toPodmanHostPath = options?.hostPathMap
    ? createPodmanHostPathMapper(options.hostPathMap)
    : hostPathMapEnv
      ? createPodmanHostPathMapper(parsePodmanHostPathMap(hostPathMapEnv))
      : undefined;
  const parentDirsToCreate = processFileMountParents(
    userMounts,
    sandboxHomedir,
  );
  const labelArgs = Object.entries({
    ...validatedWorkerLabels(options?.labels),
    [MANAGED_LABEL]: "true",
    [INSTANCE_LABEL]: PROCESS_INSTANCE,
  }).flatMap(([key, value]) => ["--label", `${key}=${value}`]);

  return createBindMountSandboxProvider({
    name: "podman",
    env: options?.env,
    sandboxHomedir,
    create: async (
      createOptions: BindMountCreateOptions,
    ): Promise<BindMountSandboxHandle> => {
      const containerName = `sandcastle-${randomUUID()}`;

      const worktreePath =
        createOptions.mounts.find(
          (m) => m.hostPath === createOptions.worktreePath,
        )?.sandboxPath ?? "/home/agent/workspace";

      assertNoContainerEngineSocketMounts(createOptions.mounts);

      // Build volume mount strings with optional SELinux label (internal + user mounts)
      const allMounts = [...createOptions.mounts, ...userMounts].map((m) =>
        toPodmanHostPath ? { ...m, hostPath: toPodmanHostPath(m.hostPath) } : m,
      );
      if (toPodmanHostPath) assertNoPodmanHostSocketMounts(allMounts);
      const volumeMounts = allMounts.map((m) =>
        formatVolumeMount(m, selinuxLabel),
      );

      // Resolve image name
      const imageName =
        configuredImageName ?? defaultImageName(createOptions.hostRepoPath);

      // Pre-flight: check Podman Machine on macOS/Windows
      if (process.platform === "darwin" || process.platform === "win32") {
        await checkPodmanMachine();
      }

      // Pre-flight: verify image exists locally
      await checkImageExists(imageName);

      const env = { ...createOptions.env, HOME: "/home/agent" };
      const { content: envFileContent, inherited: inheritedEnv } =
        formatPodmanEnvFile(env);
      const volumeArgs = volumeMounts.flatMap((v) => ["-v", v]);
      const usernsArgs = userns
        ? [`--userns=keep-id:uid=${containerUid},gid=${containerGid}`]
        : [];
      const userArgs = ["--user", `${containerUid}:${containerGid}`];
      const networks = options?.network
        ? Array.isArray(options.network)
          ? options.network
          : [options.network]
        : [];
      const networkArgs = networks.flatMap((n) => ["--network", n]);
      const groupArgs = (options?.groups ?? []).flatMap((g) => [
        "--group-add",
        String(g),
      ]);
      const deviceArgs = (options?.devices ?? []).flatMap((d) => [
        "--device",
        d,
      ]);
      const cpusArgs =
        options?.cpus !== undefined ? ["--cpus", String(options.cpus)] : [];

      // Start container via podman run. Environment values go through an
      // owner-only env file so they never appear in argv or process listings.
      const envDir = await mkdtemp(join(tmpdir(), "sandcastle-podman-env-"));
      try {
        const envFile = join(envDir, "env");
        await writeFile(envFile, envFileContent, { mode: 0o600, flag: "wx" });
        await new Promise<void>((resolve, reject) => {
          execFile(
            "podman",
            [
              "run",
              "-d",
              "--name",
              containerName,
              ...labelArgs,
              ...userArgs,
              ...usernsArgs,
              ...networkArgs,
              ...groupArgs,
              ...deviceArgs,
              ...cpusArgs,
              "-w",
              worktreePath,
              "--env-file",
              envFile,
              ...volumeArgs,
              "--entrypoint",
              "sleep",
              imageName,
              "infinity",
            ],
            {
              env:
                Object.keys(inheritedEnv).length > 0
                  ? { ...process.env, ...inheritedEnv }
                  : process.env,
            },
            (error) => {
              if (error) {
                reject(new Error(`podman run failed: ${error.message}`));
              } else {
                resolve();
              }
            },
          );
        });
      } finally {
        await rm(envDir, { recursive: true, force: true });
      }

      // Create parent directories for file mounts and chown to the container user
      for (const dir of parentDirsToCreate) {
        await new Promise<void>((resolve, reject) => {
          execFile(
            "podman",
            [
              "exec",
              "--user",
              "0:0",
              containerName,
              "sh",
              "-c",
              `mkdir -p "$1" && chown "$2" "$1"`,
              "sh",
              dir,
              `${containerUid}:${containerGid}`,
            ],
            (error) => {
              if (error) {
                reject(
                  new Error(
                    `Failed to create parent directory '${dir}' in container: ${error.message}`,
                  ),
                );
              } else {
                resolve();
              }
            },
          );
        });
      }

      // Register synchronous container cleanup via the shared shutdown registry
      // so concurrent sandboxes share a single exit/SIGINT/SIGTERM listener
      // instead of tripping Node's MaxListenersExceededWarning.
      const removeContainerSync = () => {
        try {
          execFileSync("podman", ["rm", "-f", containerName], {
            stdio: "ignore",
            timeout: 5000,
          });
        } catch {
          /* best-effort */
        }
      };
      const unregisterShutdown = registerShutdown(removeContainerSync);

      const handle: BindMountSandboxHandle = {
        worktreePath,

        exec: (
          command: string,
          opts?: {
            onLine?: (line: string) => void;
            cwd?: string;
            sudo?: boolean;
            stdin?: string;
          },
        ): Promise<ExecResult> => {
          const effectiveCommand = opts?.sudo ? `sudo ${command}` : command;
          const args = ["exec"];
          if (opts?.stdin !== undefined) args.push("-i");
          if (opts?.cwd) args.push("-w", opts.cwd);
          args.push(containerName, "sh", "-c", effectiveCommand);

          return new Promise((resolve, reject) => {
            const proc = spawn("podman", args, {
              stdio: [
                opts?.stdin !== undefined ? "pipe" : "ignore",
                "pipe",
                "pipe",
              ],
            });

            if (opts?.stdin !== undefined) {
              proc.stdin!.write(opts.stdin);
              proc.stdin!.end();
            }

            proc.on("error", (error) => {
              reject(new Error(`podman exec failed: ${error.message}`));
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
            const podmanArgs = ["exec"];
            // Allocate a pseudo-terminal when stdin looks like a TTY
            if (
              "isTTY" in opts.stdin &&
              (opts.stdin as { isTTY?: boolean }).isTTY
            ) {
              podmanArgs.push("-it");
            } else {
              podmanArgs.push("-i");
            }
            if (opts.cwd) podmanArgs.push("-w", opts.cwd);
            podmanArgs.push(containerName, ...args);

            const proc = spawn("podman", podmanArgs, {
              stdio: [opts.stdin, opts.stdout, opts.stderr] as StdioOptions,
            });

            proc.on("error", (error: Error) => {
              reject(new Error(`podman exec failed: ${error.message}`));
            });

            proc.on("close", (code: number | null) => {
              resolve({ exitCode: code ?? 0 });
            });
          });
        },

        copyFileIn: (hostPath: string, sandboxPath: string): Promise<void> =>
          new Promise((resolve, reject) => {
            execFile(
              "podman",
              ["cp", hostPath, `${containerName}:${sandboxPath}`],
              (error) => {
                if (error) {
                  reject(new Error(`podman cp (in) failed: ${error.message}`));
                } else {
                  resolve();
                }
              },
            );
          }),

        copyFileOut: (sandboxPath: string, hostPath: string): Promise<void> =>
          new Promise((resolve, reject) => {
            execFile(
              "podman",
              ["cp", `${containerName}:${sandboxPath}`, hostPath],
              (error) => {
                if (error) {
                  reject(new Error(`podman cp (out) failed: ${error.message}`));
                } else {
                  resolve();
                }
              },
            );
          }),

        close: async (): Promise<void> => {
          unregisterShutdown();
          await new Promise<void>((resolve, reject) => {
            execFile("podman", ["rm", "-f", containerName], (error) => {
              if (error) {
                reject(new Error(`podman rm failed: ${error.message}`));
              } else {
                resolve();
              }
            });
          });
        },
      };

      return handle;
    },
  });
};

// Re-export for backwards compatibility
export { defaultImageName };

const MANAGED_LABEL = "io.sandcastle.managed";
const INSTANCE_LABEL = "io.sandcastle.instance";
const PROCESS_INSTANCE = randomUUID();
const LABEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,252}$/;

/** Value of `io.sandcastle.instance` on workers created by this process. */
export const podmanWorkerInstanceId = (): string => PROCESS_INSTANCE;

const validatedWorkerLabels = (
  labels: Readonly<Record<string, string>> | undefined,
): Record<string, string> => {
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (!LABEL_KEY.test(key) || key.startsWith("io.sandcastle."))
      throw new Error(
        `Invalid Podman worker label key ${JSON.stringify(key)}; keys under io.sandcastle. are reserved`,
      );
    if (/[\r\n\0]/.test(value))
      throw new Error(`Invalid value for Podman worker label ${key}`);
  }
  return { ...labels };
};

/**
 * Remove Sandcastle-managed Podman workers that match every `scope` label but
 * were created by a different process instance, such as workers orphaned when
 * a previous coordinator crashed before its shutdown cleanup ran.
 *
 * Only call this while holding exclusive ownership of the scope (for example
 * the workspace's service ownership); it assumes no other live process owns
 * workers in that scope. Containers without `io.sandcastle.managed=true`, or
 * outside the scope, are never touched. Returns the removed container names.
 */
// Bounds a wedged Podman so cleanup cannot hold coordinator start or stop.
const CLEANUP_COMMAND_TIMEOUT_MS = 120_000;

export const removeStalePodmanWorkers = async (options: {
  readonly scope: Readonly<Record<string, string>>;
  /** Kills in-flight podman calls; an aborted run rejects without removing more. */
  readonly signal?: AbortSignal;
}): Promise<string[]> => {
  const scope = validatedWorkerLabels(options.scope);
  if (Object.keys(scope).length === 0)
    throw new Error("removeStalePodmanWorkers requires a non-empty scope");
  const filters = Object.entries({ ...scope, [MANAGED_LABEL]: "true" }).flatMap(
    ([key, value]) => ["--filter", `label=${key}=${value}`],
  );
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      "podman",
      ["ps", "-a", ...filters, "--format", "json"],
      { timeout: CLEANUP_COMMAND_TIMEOUT_MS, signal: options.signal },
      (error, out) =>
        error
          ? reject(new Error(`podman ps failed: ${error.message}`))
          : resolve(out.toString()),
    );
  });
  const containers = (JSON.parse(stdout || "[]") ?? []) as Array<{
    Id: string;
    Names?: string[];
    Labels?: Record<string, string> | null;
  }>;
  const stale = containers.filter(
    (c) =>
      c.Labels?.[MANAGED_LABEL] === "true" &&
      Object.entries(scope).every(([k, v]) => c.Labels?.[k] === v) &&
      c.Labels?.[INSTANCE_LABEL] !== PROCESS_INSTANCE,
  );
  if (stale.length === 0) return [];
  options.signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    execFile(
      "podman",
      ["rm", "-f", "-v", ...stale.map((c) => c.Id)],
      { timeout: CLEANUP_COMMAND_TIMEOUT_MS, signal: options.signal },
      (error) =>
        error
          ? reject(new Error(`podman rm failed: ${error.message}`))
          : resolve(),
    );
  });
  return stale.map((c) => c.Names?.[0] ?? c.Id);
};

/**
 * Worker label scope that ties Podman workers to one orchestration journal.
 * Workspace ids are not unique per host (the default is `local`), so the scope
 * also carries a durable per-journal identity.
 */
export const podmanWorkspaceWorkerScope = (
  workspaceId: string,
  journalId: string,
): Record<string, string> => {
  if (!workspaceId || !journalId)
    throw new Error("workspaceId and journalId are required");
  return {
    "sandcastle.workspace": workspaceId,
    "sandcastle.journal": journalId,
  };
};

export interface PodmanWorkerCleanupHandle {
  /** Settles after the immediate start-up run (success or reported failure). */
  readonly firstRun: Promise<void>;
  /** Cancels the schedule and waits for any in-flight run. */
  stop(): Promise<void>;
}

/**
 * Run {@link removeStalePodmanWorkers} immediately and then every
 * `intervalMs`, one run at a time, until stopped. Runs are skipped whenever
 * `isOwner()` returns false, so start it only after acquiring exclusive
 * ownership of the scope and stop it before releasing that ownership.
 * `stop()` kills an in-flight run instead of waiting for Podman, so it settles
 * promptly. Failures are passed to `onError` and never stop the schedule.
 */
export const startPodmanWorkerCleanup = (options: {
  readonly scope: Readonly<Record<string, string>>;
  readonly intervalMs: number;
  readonly isOwner?: () => boolean;
  readonly onRemoved?: (names: string[]) => void;
  readonly onError?: (error: unknown) => void;
  readonly remove?: typeof removeStalePodmanWorkers;
}): PodmanWorkerCleanupHandle => {
  if (!Number.isInteger(options.intervalMs) || options.intervalMs < 1)
    throw new Error("intervalMs must be a positive integer");
  const scope = validatedWorkerLabels(options.scope);
  if (Object.keys(scope).length === 0)
    throw new Error("startPodmanWorkerCleanup requires a non-empty scope");
  const remove = options.remove ?? removeStalePodmanWorkers;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  const abort = new AbortController();
  const runOnce = async () => {
    if (stopped || (options.isOwner && !options.isOwner())) return;
    try {
      const removed = await remove({ scope, signal: abort.signal });
      if (removed.length > 0) options.onRemoved?.(removed);
    } catch (error) {
      if (!stopped) options.onError?.(error);
    }
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = runOnce().finally(schedule);
    }, options.intervalMs);
    timer.unref?.();
  };
  const firstRun = runOnce().finally(schedule);
  inFlight = firstRun;
  return {
    firstRun,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      abort.abort();
      await inFlight;
    },
  };
};

const DEFAULT_CLEANUP_INTERVAL_MS = 300_000;

/**
 * Read the opt-in coordinator cleanup settings. Returns `undefined` unless
 * `SANDCASTLE_PODMAN_WORKER_CLEANUP=1`; `SANDCASTLE_PODMAN_WORKER_CLEANUP_INTERVAL_MS`
 * (10 s to 24 h, default 5 min) sets the schedule. Invalid values throw.
 */
export const podmanWorkerCleanupFromEnv = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): { intervalMs: number } | undefined => {
  const enabled = env.SANDCASTLE_PODMAN_WORKER_CLEANUP;
  if (enabled === undefined || enabled === "" || enabled === "0")
    return undefined;
  if (enabled !== "1")
    throw new Error("SANDCASTLE_PODMAN_WORKER_CLEANUP must be 0 or 1");
  const raw = env.SANDCASTLE_PODMAN_WORKER_CLEANUP_INTERVAL_MS;
  if (raw === undefined || raw === "")
    return { intervalMs: DEFAULT_CLEANUP_INTERVAL_MS };
  const intervalMs = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 10_000 ||
    intervalMs > 86_400_000
  )
    throw new Error(
      "SANDCASTLE_PODMAN_WORKER_CLEANUP_INTERVAL_MS must be an integer from 10000 to 86400000",
    );
  return { intervalMs };
};

/**
 * Serialize container environment for `podman run --env-file`.
 *
 * Podman reads `KEY=value` lines verbatim but cannot represent line breaks in
 * a value. Such values are written as key-only lines and supplied through the
 * Podman client's own environment (`inherited`), which Podman resolves for
 * key-only entries; they still never appear in argv.
 */
export const formatPodmanEnvFile = (
  env: Readonly<Record<string, string>>,
): { content: string; inherited: Record<string, string> } => {
  const lines: string[] = [];
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      key === "" ||
      /[=\r\n\0]/.test(key) ||
      /^[\s#]/.test(key) ||
      key.endsWith("*")
    ) {
      throw new Error(
        `Invalid environment variable name for Podman: ${JSON.stringify(key)}`,
      );
    }
    if (/[\r\n]/.test(value)) {
      lines.push(key);
      inherited[key] = value;
    } else {
      lines.push(`${key}=${value}`);
    }
  }
  return { content: lines.length ? `${lines.join("\n")}\n` : "", inherited };
};

const checkImageExists = (imageName: string): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    execFile("podman", ["image", "inspect", imageName], (error) => {
      if (error) {
        reject(
          new Error(
            `Image '${imageName}' not found locally. Build it first with 'podman build -t ${imageName} .'`,
          ),
        );
      } else {
        resolve();
      }
    });
  });

const podmanMachineError = () =>
  new Error(
    "Podman Machine is not running. Run 'podman machine init && podman machine start' first.",
  );

const checkPodmanMachine = (): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    execFile(
      "podman",
      ["machine", "list", "--format", "json"],
      (error, stdout) => {
        if (error) {
          reject(podmanMachineError());
          return;
        }
        try {
          const machines = JSON.parse(stdout.toString()) as Array<{
            Running?: boolean;
          }>;
          if (machines.some((m) => m.Running)) {
            resolve();
          } else {
            reject(podmanMachineError());
          }
        } catch {
          reject(podmanMachineError());
        }
      },
    );
  });
