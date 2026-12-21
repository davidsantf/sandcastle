/**
 * Opt-in live tests for Podman worker cleanup and linked-worktree restart.
 *
 * Requires a running rootless Podman. Run with SANDCASTLE_PODMAN_TESTS=1.
 * Builds a minimal worker image (`localhost/sandcastle-worker-test:dev`, git
 * plus an `agent` user with uid 1000) from the pinned Node base, creates and
 * removes its own containers and temporary repositories, and never removes
 * containers outside its own random test scope.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorktree } from "../createWorktree.js";
import { OrchestrationWorkspaceStore } from "../OrchestrationWorkspace.js";
import { podmanWorkerJournalId } from "../OrchestrationWorkspaceServiceCli.js";
import { SANDBOX_REPO_DIR } from "../SandboxFactory.js";
import { startSandbox } from "../startSandbox.js";
import type { BindMountSandboxHandle } from "../SandboxProvider.js";
import { podman, removeStalePodmanWorkers } from "./podman.js";

const enabled = process.env.SANDCASTLE_PODMAN_TESTS === "1";
const image = "localhost/sandcastle-worker-test:dev";
const baseImage =
  "docker.io/library/node:22.23.2-bookworm-slim@sha256:43aeff40f4afc22e83f7589a2f37e111cff5ca84529571f1c8415bcc5fcc21b2";
const scopeKey = "dev.sandcastle-test/run";
const scope = `live-${randomUUID().slice(0, 8)}`;
// Second scope value of this run, used to prove scoped cleanup leaves it alone.
const otherScope = `${scope}-other`;
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const temp: string[] = [];

const tmp = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temp.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Sandcastle Test",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
const scopedContainers = (value = scope) =>
  execFileSync(
    "podman",
    [
      "ps",
      "-a",
      "--filter",
      `label=${scopeKey}=${value}`,
      "--format",
      "{{.Names}}",
    ],
    { encoding: "utf8" },
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
// Remove only containers carrying one of this run's exact scope values.
const removeRunContainers = () => {
  for (const value of [scope, otherScope]) {
    const names = scopedContainers(value);
    if (names.length) spawnSync("podman", ["rm", "-f", "-v", ...names]);
  }
};

beforeAll(() => {
  if (!enabled) return;
  if (spawnSync("podman", ["image", "exists", image]).status === 0) return;
  const context = tmp("sc-worker-image-");
  fs.writeFileSync(
    path.join(context, "Containerfile"),
    [
      `FROM ${baseImage}`,
      "RUN apt-get update && apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 && rm -rf /var/lib/apt/lists/*",
      "RUN usermod -l agent -d /home/agent -m node && groupmod -n agent node",
      "USER agent",
      "",
    ].join("\n"),
  );
  execFileSync("podman", ["build", "-t", image, context], { stdio: "ignore" });
}, 600_000);

afterAll(async () => {
  if (!enabled) return;
  // A killed creator's in-flight `podman run` (or a timed-out create) can still
  // produce a container after the test ends: sweep until the run's scopes stay
  // empty for three consecutive checks, bounded at about 90 s.
  for (let empty = 0, i = 0; empty < 3 && i < 30; i++) {
    removeRunContainers();
    empty =
      scopedContainers(scope).length + scopedContainers(otherScope).length === 0
        ? empty + 1
        : 0;
    if (empty < 3) await new Promise((r) => setTimeout(r, 3_000));
  }
  for (const dir of temp) fs.rmSync(dir, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!enabled)("Podman workers (live)", () => {
  it.skipIf(process.platform !== "win32")(
    "rejects a Windows CRLF checkout that Linux Git would report as modified",
    async () => {
      const dir = tmp("sc-crlf-");
      git(dir, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(dir, "sample.txt"), "seed\n");
      git(dir, "-c", "core.autocrlf=false", "add", "sample.txt");
      git(dir, "commit", "-qm", "seed");
      fs.unlinkSync(path.join(dir, "sample.txt"));
      git(dir, "-c", "core.autocrlf=true", "checkout", "--", "sample.txt");
      expect(fs.readFileSync(path.join(dir, "sample.txt"), "utf8")).toBe(
        "seed\r\n",
      );
      expect(
        git(dir, "-c", "core.autocrlf=true", "status", "--porcelain"),
      ).toBe("");

      const provider = podman({
        imageName: image,
        selinuxLabel: false,
        labels: { [scopeKey]: scope },
      });
      if (provider.tag !== "bind-mount") {
        throw new Error("Expected a bind-mount Podman provider");
      }
      const rawWorker = await provider.create({
        worktreePath: dir,
        hostRepoPath: dir,
        mounts: [{ hostPath: dir, sandboxPath: SANDBOX_REPO_DIR }],
        env: {},
      });
      try {
        const status = await rawWorker.exec(
          `git -c safe.directory=${SANDBOX_REPO_DIR} -c core.autocrlf=false -c core.filemode=false status --porcelain`,
        );
        expect(status.exitCode, status.stderr).toBe(0);
        expect(status.stdout.trimEnd()).toBe(" M sample.txt");
      } finally {
        await rawWorker.close();
      }

      await expect(
        Effect.runPromise(
          startSandbox({
            provider,
            hostRepoDir: dir,
            env: {},
            worktreeOrRepoPath: dir,
            gitMounts: [],
            repoDir: SANDBOX_REPO_DIR,
          }),
        ),
      ).rejects.toThrow(/Windows bind-mount Git preflight failed.*sample\.txt/);
      expect(scopedContainers()).toEqual([]);
    },
    120_000,
  );

  it("maps explicit coordinator path aliases to Podman-host paths and rejects unmapped, traversal and socket paths before creating a worker", async () => {
    const outer = tmp("sc-alias-outer-");
    const nested = tmp("sc-alias-nested-");
    fs.mkdirSync(path.join(outer, "repo"));
    fs.writeFileSync(path.join(outer, "repo", "marker.txt"), "outer\n");
    fs.writeFileSync(path.join(nested, "marker.txt"), "nested\n");
    // Path of the same directory on the Podman host: the WSL machine sees
    // Windows drives under /mnt/<drive>; a Linux host sees it unchanged.
    const podmanHost = (dir: string) =>
      process.platform === "win32"
        ? `/mnt/${dir[0]!.toLowerCase()}${dir.slice(2).replaceAll("\\", "/")}`
        : dir;
    // A coordinator-only alias that exists on neither the test host nor the
    // Podman host, as when the coordinator runs in its own container.
    const alias = `/sandcastle-alias-${scope}`;
    const hostPathMap = [
      { coordinatorPath: alias, podmanHostPath: podmanHost(outer) },
      {
        coordinatorPath: `${alias}/nested`,
        podmanHostPath: podmanHost(nested),
      },
    ];
    const provider = podman({
      imageName: image,
      selinuxLabel: false,
      labels: { [scopeKey]: scope },
      hostPathMap,
    });
    if (provider.tag !== "bind-mount")
      throw new Error("Expected a bind-mount Podman provider");
    const create = (mounts: { hostPath: string; sandboxPath: string }[]) =>
      provider.create({
        worktreePath: mounts[0]!.hostPath,
        hostRepoPath: mounts[0]!.hostPath,
        mounts,
        env: {},
      });

    for (const [hostPath, message] of [
      [
        `/sandcastle-unmapped-${scope}/repo`,
        /is not mapped to the Podman host/,
      ],
      [`${alias}/../etc`, /is not mapped to the Podman host/],
      [`${alias}/repo/../../srv/escaped`, /is not mapped/],
    ] as const)
      await expect(
        create([{ hostPath, sandboxPath: "/home/agent/workspace" }]),
      ).rejects.toThrow(message);
    await expect(
      podman({
        imageName: image,
        selinuxLabel: false,
        labels: { [scopeKey]: scope },
        hostPathMap: [
          { coordinatorPath: alias, podmanHostPath: "/run/user/1000" },
        ],
      }).create({
        worktreePath: `${alias}/podman`,
        hostRepoPath: `${alias}/podman`,
        mounts: [
          { hostPath: `${alias}/podman`, sandboxPath: "/home/agent/workspace" },
        ],
        env: {},
      }),
    ).rejects.toThrow(/container engine control socket/);
    expect(scopedContainers()).toEqual([]);

    const worker = await create([
      { hostPath: `${alias}/repo`, sandboxPath: "/home/agent/workspace" },
      { hostPath: `${alias}/nested`, sandboxPath: "/home/agent/nested" },
      // Leaves the nested entry through "..", so it must map via the outer one.
      {
        hostPath: `${alias}/nested/../repo`,
        sandboxPath: "/home/agent/escaped",
      },
    ]);
    try {
      const [containerName] = scopedContainers();
      expect(containerName).toBeDefined();
      const inspected = JSON.parse(
        execFileSync(
          "podman",
          ["inspect", "--format", "{{json .Mounts}}", containerName!],
          { encoding: "utf8" },
        ),
      ) as { Source: string; Destination: string }[];
      expect(
        Object.fromEntries(inspected.map((m) => [m.Destination, m.Source])),
      ).toMatchObject({
        "/home/agent/workspace": podmanHost(path.join(outer, "repo")),
        "/home/agent/nested": podmanHost(nested),
        "/home/agent/escaped": podmanHost(path.join(outer, "repo")),
      });
      const result = await worker.exec(
        "cat /home/agent/workspace/marker.txt /home/agent/nested/marker.txt /home/agent/escaped/marker.txt && echo from-worker > /home/agent/workspace/out.txt && stat -c %u /home/agent/workspace/out.txt",
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual([
        "outer",
        "nested",
        "outer",
        "1000",
      ]);
      expect(fs.readFileSync(path.join(outer, "repo", "out.txt"), "utf8")).toBe(
        "from-worker\n",
      );
    } finally {
      await worker.close();
    }
    expect(scopedContainers()).toEqual([]);
  }, 300_000);

  it("removes workers orphaned by a SIGKILLed creator and leaves other scopes and live instances alone", async () => {
    const dir = tmp("sc-orphan-");
    const script = path.join(dir, "create-worker.mts");
    const providerUrl = new URL("./podman.ts", import.meta.url).href;
    fs.writeFileSync(
      script,
      `import { podman } from ${JSON.stringify(providerUrl)};
const provider = podman({ imageName: ${JSON.stringify(image)}, selinuxLabel: false, labels: { ${JSON.stringify(scopeKey)}: process.argv[2] } });
const dir = ${JSON.stringify(dir)};
await provider.create({ worktreePath: dir, hostRepoPath: dir, mounts: [{ hostPath: dir, sandboxPath: "/home/agent/workspace" }], env: {} });
console.log("READY");
setInterval(() => {}, 1000);
`,
    );
    const creators: ReturnType<typeof spawn>[] = [];
    const createOrphan = (label: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", script, label],
          { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
        );
        creators.push(child);
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`creator did not become ready: ${err}`));
        }, 60_000);
        child.stderr.on("data", (d) => (err += d));
        child.stdout.on("data", (d) => {
          if (String(d).includes("READY")) {
            clearTimeout(timer);
            child.kill("SIGKILL");
            child.once("exit", () => resolve());
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          if (code !== null)
            reject(new Error(`creator exited ${code}: ${err}`));
        });
      });

    let live: BindMountSandboxHandle | undefined;
    try {
      await createOrphan(scope);
      await createOrphan(otherScope);
      const provider = podman({
        imageName: image,
        selinuxLabel: false,
        labels: { [scopeKey]: scope },
      });
      if (provider.tag !== "bind-mount")
        throw new Error("Expected a bind-mount Podman provider");
      // Bounded so `finally` runs within the test timeout; a handle that
      // resolves after the deadline is closed as soon as it exists.
      const creating = provider.create({
        worktreePath: dir,
        hostRepoPath: dir,
        mounts: [{ hostPath: dir, sandboxPath: "/home/agent/workspace" }],
        env: {},
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      live = await Promise.race([
        creating,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            creating.then((late) => late.close()).catch(() => undefined);
            reject(new Error("live worker create timed out"));
          }, 90_000);
        }),
      ]).finally(() => clearTimeout(timer));
      expect(scopedContainers()).toHaveLength(2);
      const removed = await removeStalePodmanWorkers({
        scope: { [scopeKey]: scope },
      });
      expect(removed).toHaveLength(1);
      expect(scopedContainers()).toHaveLength(1);
      expect((await live.exec("echo alive")).stdout.trim()).toBe("alive");
      expect(scopedContainers(otherScope)).toHaveLength(1);
    } finally {
      for (const child of creators)
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
      await live?.close().catch(() => undefined);
      removeRunContainers();
    }
    expect(scopedContainers()).toEqual([]);
    expect(scopedContainers(otherScope)).toEqual([]);
  }, 300_000);

  it("restarts a worker from a nested linked worktree and retains shared Git metadata", async () => {
    const root = tmp("sc-linked-");
    const main = path.join(root, "main");
    fs.mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    // Git for Windows defaults to core.autocrlf=true; Linux workers would then
    // see every CRLF checkout as modified (see deploy/podman/README.md).
    git(main, "config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(main, "README.md"), "seed\n");
    git(main, "add", "README.md");
    git(main, "commit", "-q", "-m", "seed");
    const hostWorktree = path.join(root, "host-wt");
    git(main, "worktree", "add", "-q", "-b", "host", hostWorktree);

    const provider = podman({
      imageName: image,
      selinuxLabel: false,
      labels: { [scopeKey]: scope },
    });
    const wt = await createWorktree({
      branchStrategy: { type: "branch", branch: "agent/live" },
      cwd: hostWorktree,
    });
    try {
      const first = await wt.createSandbox({ sandbox: provider });
      const commit = await first.exec(
        'echo one > one.txt && git add one.txt && git -c user.name=w -c user.email=w@example.invalid commit -q -m "worker one" && git rev-parse HEAD',
      );
      expect(commit.exitCode, commit.stderr).toBe(0);
      const sha = commit.stdout.trim().split("\n").pop()!;
      await first.close();

      // Restart: a fresh worker container on the same linked worktree.
      const second = await wt.createSandbox({ sandbox: provider });
      const state = await second.exec(
        "git rev-parse HEAD && git status --porcelain && git log --format=%s -1",
      );
      expect(state.exitCode, state.stderr).toBe(0);
      expect(
        state.stdout.trim().split("\n"),
        JSON.stringify(state.stdout),
      ).toEqual([sha, "worker one"]);
      await second.close();

      expect(git(main, "rev-parse", "agent/live")).toBe(sha);
      expect(git(main, "worktree", "list", "--porcelain")).toContain(
        "branch refs/heads/agent/live",
      );
      expect(git(main, "fsck", "--no-progress")).toBe("");
    } finally {
      await wt.close();
    }
    expect(scopedContainers()).toEqual([]);
  }, 300_000);

  it("removes stale workers of its own journal when the coordinator starts and on its schedule", async () => {
    const cli = path.join(repoRoot, "dist", "main.js");
    expect(fs.existsSync(cli), "run npm run build first").toBe(true);
    const dir = tmp("sc-coordinator-cleanup-");
    const database = path.join(dir, "workspace.db");
    execFileSync(
      process.execPath,
      [cli, "orchestrate", "workspace", "init", "--database", database],
      { encoding: "utf8", windowsHide: true },
    );
    const store = new OrchestrationWorkspaceStore(database);
    const journalId = podmanWorkerJournalId(store, "local");
    store.close();
    const orphan = (journal: string) =>
      execFileSync(
        "podman",
        [
          "run",
          "-d",
          "--label",
          "io.sandcastle.managed=true",
          "--label",
          `io.sandcastle.instance=${randomUUID()}`,
          "--label",
          "sandcastle.workspace=local",
          "--label",
          `sandcastle.journal=${journal}`,
          "--label",
          `${scopeKey}=${scope}`,
          image,
          "sleep",
          "600",
        ],
        { encoding: "utf8" },
      ).trim();
    const inJournal = (journal: string) =>
      execFileSync(
        "podman",
        [
          "ps",
          "-a",
          "-q",
          "--no-trunc",
          "--filter",
          `label=sandcastle.journal=${journal}`,
        ],
        { encoding: "utf8" },
      )
        .split(/\r?\n/)
        .filter(Boolean);
    orphan(journalId);
    const otherJournal = randomUUID();
    const foreign = orphan(otherJournal);

    const child = spawn(
      process.execPath,
      [
        cli,
        "orchestrate",
        "workspace",
        "start",
        "--database",
        database,
        "--control-directory",
        path.join(dir, "controls"),
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          SANDCASTLE_PODMAN_WORKER_CLEANUP: "1",
          SANDCASTLE_PODMAN_WORKER_CLEANUP_INTERVAL_MS: "10000",
        },
      },
    );
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const waitFor = async (check: () => boolean, ms: number, what: string) => {
      const deadline = Date.now() + ms;
      while (!check()) {
        if (Date.now() > deadline || child.exitCode !== null)
          throw new Error(`${what} timed out: ${stdout}\n${stderr}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    try {
      await waitFor(
        () => stdout.includes('"event":"service-ready"'),
        60_000,
        "service-ready",
      );
      const events = stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line));
      const cleanupIndex = events.findIndex(
        (e) => e.event === "podman-worker-cleanup",
      );
      expect(cleanupIndex, stdout).toBeGreaterThanOrEqual(0);
      expect(events[cleanupIndex].removed).toHaveLength(1);
      expect(
        events.findIndex((e) => e.event === "service-ready"),
      ).toBeGreaterThan(cleanupIndex);
      expect(inJournal(journalId)).toEqual([]);
      expect(inJournal(otherJournal)).toEqual([foreign]);

      orphan(journalId);
      await waitFor(
        () => inJournal(journalId).length === 0,
        30_000,
        "scheduled cleanup",
      );
      expect(inJournal(otherJournal)).toEqual([foreign]);
      expect(stderr).not.toContain("podman-worker-cleanup-failed");
    } finally {
      child.kill();
      await exited;
      spawnSync("podman", ["rm", "-f", "-v", foreign]);
    }
  }, 300_000);
});
