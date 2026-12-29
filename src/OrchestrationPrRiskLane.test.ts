import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { GithubWorkflowTransport } from "./OrchestrationGithubWorkflow.js";
import {
  prRiskKey,
  readPrRiskRecord,
  runNativePrRiskStep,
  runWorkspacePrRiskLane,
} from "./OrchestrationPrRiskLane.js";
import type { WorkspaceNativeTickContext } from "./OrchestrationNativeDispatch.js";
import { gitRiskUnavailableReason } from "./OrchestrationPrRisk.js";

const binding = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("./OrchestrationNativeDispatch.js", () => ({
  readNativeDispatchBinding: () => binding.value,
}));

const account = {
  kind: "github-cli" as const,
  account: "sandcastle-bot",
  allowedAccounts: ["sandcastle-bot"],
};
const memoryStore = () => {
  const values = new Map<string, { version: number; value: unknown }>();
  return {
    values,
    read: (key: string) => values.get(key) ?? { version: 0, value: null },
    compareAndSwap: (key: string, version: number, value: unknown) => {
      if ((values.get(key)?.version ?? 0) !== version) return false;
      values.set(key, { version: version + 1, value: structuredClone(value) });
      return true;
    },
  };
};

const root = mkdtempSync(path.join(os.tmpdir(), "sandcastle-risk-lane-"));
const git = (...args: string[]) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
git("init", "-q", "-b", "main");
writeFileSync(path.join(root, "README.md"), "base\n");
git("add", ".");
git("commit", "-q", "-m", "base");
const base = git("rev-parse", "HEAD");
writeFileSync(path.join(root, "README.md"), "base\nmore docs\n");
git("commit", "-q", "-am", "docs");
const head = git("rev-parse", "HEAD");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const world = () => {
  const state = { head, base, reads: 0, moveOnRead: 0 };
  const calls: string[] = [];
  const api = vi.fn<GithubWorkflowTransport>(async (endpoint, method) => {
    calls.push(`${method} ${endpoint}`);
    state.reads++;
    if (state.moveOnRead && state.reads === state.moveOnRead)
      state.head = "f".repeat(40);
    return { head: { sha: state.head }, base: { sha: state.base } };
  });
  return { state, calls, api };
};

const stepOptions = (w: ReturnType<typeof world>, store = memoryStore()) => ({
  store,
  namespace: "ws",
  proposalId: "p1",
  repository: "org/repo",
  pullRequest: 7,
  repositoryRoot: root,
  api: w.api,
  account,
  signal: new AbortController().signal,
});

describe("native PR risk step", () => {
  it("records one exact head/base tier with GET reads only, then retains it", async () => {
    const w = world();
    const options = stepOptions(w);
    expect(await runNativePrRiskStep(options)).toBe("recorded");
    expect(
      readPrRiskRecord(options.store, "ws", "p1", 7, head, base),
    ).toMatchObject({ tier: "low", headRevision: head, targetRevision: base });
    expect(await runNativePrRiskStep(options)).toBe("retained");
    expect(w.calls.every((call) => call.startsWith("GET "))).toBe(true);
    // A record for another base is never shown for this one.
    expect(
      readPrRiskRecord(options.store, "ws", "p1", 7, head, "e".repeat(40)),
    ).toBeNull();
  }, 30_000);

  it("records nothing when the head moves during classification", async () => {
    const w = world();
    w.state.moveOnRead = 2;
    const options = stepOptions(w);
    expect(await runNativePrRiskStep(options)).toBe("moved");
    expect(options.store.values.size).toBe(0);
  }, 30_000);

  it("records nothing for an unbound or failed Git classification", async () => {
    for (const result of [
      { headRevision: null, targetRevision: null, reason: "local override" },
      {
        headRevision: head,
        targetRevision: base,
        reason: gitRiskUnavailableReason,
      },
    ]) {
      const options = {
        ...stepOptions(world()),
        read: vi.fn(async () => ({
          tier: "high" as const,
          mergeBase: null,
          changedFiles: [],
          ...result,
        })),
      };
      expect(await runNativePrRiskStep(options)).toBe("unresolved");
      expect(options.store.values.size).toBe(0);
    }
  }, 30_000);

  it("records nothing when missing commits cannot be fetched", async () => {
    const w = world();
    w.state.head = "9".repeat(40);
    const fetchRevisions = vi.fn(async () => {
      throw new Error("offline");
    });
    const options = { ...stepOptions(w), fetchRevisions };
    expect(await runNativePrRiskStep(options)).toBe("unresolved");
    expect(fetchRevisions).toHaveBeenCalledWith(
      ["9".repeat(40)],
      expect.anything(),
    );
    expect(options.store.values.size).toBe(0);
    expect(
      options.store.read(prRiskKey("ws", "p1", 7, "9".repeat(40), base)).value,
    ).toBeNull();
  }, 30_000);
});

describe("native PR risk lane", () => {
  const context = (signal = new AbortController().signal) =>
    ({
      store: memoryStore(),
      signal,
      configuration: {
        id: "ws",
        discovery: [
          {
            id: "src",
            hub: { kind: "github", repository: "org/repo" },
            authentication: account,
          },
        ],
        runtime: {
          changeRequests: [
            {
              sourceId: "src",
              followup: { pullRequests: [7], readiness: { comment: true } },
            },
          ],
        },
      },
    }) as unknown as WorkspaceNativeTickContext;
  binding.value = {
    proposal: { source: { sourceId: "src" } },
    task: { projectId: "api" },
    catalog: { projects: [{ id: "api", repositoryRoot: root }] },
  };

  it("refreshes beside the worker, bounds each run and stops after the worker settles", async () => {
    let settle!: () => void;
    const done = new Promise<void>((resolve) => (settle = resolve));
    const step = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      if (step.mock.calls.length === 1)
        // A hung run is cut off by its own budget, not by the worker.
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      if (step.mock.calls.length === 3) settle();
      return "recorded" as const;
    });
    const diagnostics = await runWorkspacePrRiskLane(context(), "p1", 7, {
      done,
      step,
      runBudgetMs: 20,
      intervalMs: 5,
    });
    expect(step).toHaveBeenCalledTimes(3);
    expect(diagnostics).toEqual([
      "PR #7: risk evidence failed; no risk recorded (evidence only)",
    ]);
  });

  it("is disabled by readiness.risk false and never runs for unlisted PRs", async () => {
    const step = vi.fn();
    const off = context();
    (
      off.configuration.runtime.changeRequests![0]!.followup!.readiness as {
        risk?: boolean;
      }
    ).risk = false;
    expect(
      await runWorkspacePrRiskLane(off, "p1", 7, {
        done: Promise.resolve(),
        step,
      }),
    ).toEqual([]);
    expect(
      await runWorkspacePrRiskLane(context(), "p1", 8, {
        done: Promise.resolve(),
        step,
      }),
    ).toEqual([]);
    expect(step).not.toHaveBeenCalled();
  });

  it("does not delay a settled worker beyond one bounded run", async () => {
    const step = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    );
    const started = Date.now();
    await runWorkspacePrRiskLane(context(), "p1", 7, {
      done: Promise.resolve(),
      step,
      runBudgetMs: 60_000,
      graceMs: 50,
      intervalMs: 60_000,
    });
    expect(step).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
