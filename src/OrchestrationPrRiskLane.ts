import { execFile } from "node:child_process";
import { z } from "zod";
import { digest } from "./MultiProjectProtocol.js";
import {
  createGithubAccountEnvironment,
  type GithubAccountAuthentication,
} from "./OrchestrationGithubAccount.js";
import {
  githubWorkflowTransport,
  type GithubWorkflowTransport,
} from "./OrchestrationGithubWorkflow.js";
import {
  readNativeDispatchBinding,
  type WorkspaceNativeTickContext,
} from "./OrchestrationNativeDispatch.js";
import {
  gitRiskUnavailableReason,
  readGitPrRisk,
} from "./OrchestrationPrRisk.js";
import type { OrchestrationIntakeStore } from "./OrchestrationProposal.js";

/**
 * Native risk-evidence lane (#91). The sole writer of durable risk records:
 * it reads the PR head/base with GET, makes both commits local and classifies
 * them with the installed policy. It never writes to GitHub, and nothing on
 * the worker, observer, credential or readiness path awaits it. Risk is
 * evidence only and never approves, gates, skips or weakens anything.
 */
const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);

export const prRiskRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  pullRequest: z.number().int().positive(),
  tier: z.enum(["low", "medium", "high"]),
  reason: z.string().min(1).max(300),
  headRevision: sha,
  targetRevision: sha,
  mergeBase: sha.nullable(),
  changedFileCount: z.number().int().nonnegative(),
});
export type PrRiskRecord = z.infer<typeof prRiskRecordSchema>;

export const prRiskKey = (
  namespace: string,
  proposalId: string,
  pullRequest: number,
  headRevision: string,
  targetRevision: string,
) =>
  `native-pr-risk/${digest([namespace, proposalId, pullRequest, headRevision, targetRevision])}`;

/** Local-only read; a missing or mismatched record is simply absent evidence. */
export function readPrRiskRecord(
  store: Pick<OrchestrationIntakeStore, "read">,
  namespace: string,
  proposalId: string,
  pullRequest: number,
  headRevision: string,
  targetRevision: string,
): PrRiskRecord | null {
  try {
    const parsed = prRiskRecordSchema.safeParse(
      store.read(
        prRiskKey(
          namespace,
          proposalId,
          pullRequest,
          headRevision,
          targetRevision,
        ),
      ).value,
    );
    return parsed.success &&
      parsed.data.pullRequest === pullRequest &&
      parsed.data.headRevision === headRevision &&
      parsed.data.targetRevision === targetRevision
      ? parsed.data
      : null;
  } catch {
    return null;
  }
}

const pullSchema = z.object({
  head: z.object({ sha }),
  base: z.object({ sha }),
});

export type PrRiskStepOutcome =
  | "recorded"
  | "retained"
  | "unresolved"
  | "moved";

export interface PrRiskStepOptions {
  store: OrchestrationIntakeStore;
  namespace: string;
  proposalId: string;
  repository: string;
  pullRequest: number;
  repositoryRoot: string;
  api: GithubWorkflowTransport;
  account: GithubAccountAuthentication;
  signal: AbortSignal;
  /** Makes the named commits local; a failure records nothing. */
  fetchRevisions?(
    revisions: readonly string[],
    signal: AbortSignal,
  ): Promise<unknown>;
  read?: typeof readGitPrRisk;
}

const git = (
  repositoryRoot: string,
  args: string[],
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1" },
) =>
  new Promise<void>((resolve, reject) =>
    execFile(
      "git",
      ["-C", repositoryRoot, ...args],
      { env, signal, windowsHide: true, timeout: 120_000 },
      (error) => (error ? reject(error) : resolve()),
    ),
  );

/** One exact-head classification. Write-once per PR, head and base. */
export async function runNativePrRiskStep(
  options: PrRiskStepOptions,
): Promise<PrRiskStepOutcome> {
  const { store, signal, repositoryRoot } = options;
  const readPull = async () =>
    pullSchema.parse(
      await options.api(
        `repos/${options.repository}/pulls/${options.pullRequest}`,
        "GET",
        undefined,
        signal,
        options.account,
      ),
    );
  const pull = await readPull();
  const head = pull.head.sha;
  const target = pull.base.sha;
  const key = prRiskKey(
    options.namespace,
    options.proposalId,
    options.pullRequest,
    head,
    target,
  );
  const held = store.read(key);
  if (held.value !== null) return "retained";
  const missing: string[] = [];
  for (const revision of [target, head])
    await git(
      repositoryRoot,
      ["cat-file", "-e", `${revision}^{commit}`],
      signal,
    ).catch(() => {
      signal.throwIfAborted();
      missing.push(revision);
    });
  if (missing.length)
    try {
      await (options.fetchRevisions
        ? options.fetchRevisions(missing, signal)
        : git(
            repositoryRoot,
            [
              "-c",
              "credential.helper=",
              "-c",
              "credential.helper=!gh auth git-credential",
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              "--no-auto-gc",
              `https://github.com/${options.repository}.git`,
              ...missing,
            ],
            signal,
            await createGithubAccountEnvironment(options.account)(signal),
          ));
      for (const revision of missing)
        await git(
          repositoryRoot,
          ["cat-file", "-e", `${revision}^{commit}`],
          signal,
        );
    } catch {
      signal.throwIfAborted();
      return "unresolved";
    }
  const risk = await (options.read ?? readGitPrRisk)(
    repositoryRoot,
    target,
    head,
    signal,
  );
  // Only a classification bound to exactly this head and base is durable; a
  // failed or unbound Git read records nothing and is retried next run.
  if (
    risk.headRevision !== head ||
    risk.targetRevision !== target ||
    risk.reason === gitRiskUnavailableReason
  )
    return "unresolved";
  const latest = await readPull();
  if (latest.head.sha !== head || latest.base.sha !== target) return "moved";
  const record: PrRiskRecord = prRiskRecordSchema.parse({
    schemaVersion: 1,
    pullRequest: options.pullRequest,
    tier: risk.tier,
    reason: risk.reason.slice(0, 300),
    headRevision: head,
    targetRevision: target,
    mergeBase: risk.mergeBase,
    changedFileCount: risk.changedFiles.length,
  });
  if (
    !store.compareAndSwap(key, held.version, record, {
      kind: `native-pr-risk-${record.tier}`,
      at: new Date().toISOString(),
    })
  ) {
    if (store.read(key).value !== null) return "retained";
    throw new Error("Risk record write conflict");
  }
  return "recorded";
}

export interface PrRiskLaneOptions {
  /** Worker settlement; no new lane run starts after it settles. */
  done: Promise<unknown>;
  github?: GithubWorkflowTransport;
  runBudgetMs?: number;
  /** Abort an in-flight run this long after the worker settles. */
  graceMs?: number;
  intervalMs?: number;
  step?: typeof runNativePrRiskStep;
  fetchRevisions?: PrRiskStepOptions["fetchRevisions"];
}

/**
 * Runs beside the PR follow-up worker. Each run has its own abort budget; the
 * lane never throws, and its outcomes are diagnostics only.
 */
export async function runWorkspacePrRiskLane(
  context: WorkspaceNativeTickContext,
  proposalId: string,
  pullRequest: number,
  options: PrRiskLaneOptions,
): Promise<string[]> {
  const diagnostics: string[] = [];
  let stopped = false;
  let wake = () => {};
  // After the worker settles, an in-flight run gets only a short grace so the
  // lane never holds the tick for a full run budget.
  const grace = new AbortController();
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    graceTimer = setTimeout(
      () => grace.abort(new Error("Risk lane grace ended")),
      options.graceMs ?? 5_000,
    );
    wake();
  };
  void options.done.then(stop, stop);
  const outer = AbortSignal.any([
    context.settlementSignal ?? context.signal,
    grace.signal,
  ]);
  try {
    return await laneLoop();
  } finally {
    clearTimeout(graceTimer);
  }
  async function laneLoop(): Promise<string[]> {
    let step: Omit<PrRiskStepOptions, "signal">;
    try {
      const config = context.configuration;
      const { proposal, task, catalog } = readNativeDispatchBinding(
        context.store,
        config.id,
        proposalId,
      );
      const source = config.discovery.find(
        (value) => value.id === proposal.source.sourceId,
      );
      const rule = config.runtime.changeRequests?.find(
        (value) => value.sourceId === source?.id,
      );
      const project = catalog.projects.find(
        (value) => value.id === task.projectId,
      );
      if (
        source?.hub.kind !== "github" ||
        source.authentication?.kind !== "github-cli" ||
        !rule?.followup?.readiness ||
        rule.followup.readiness.risk === false ||
        !rule.followup.pullRequests.includes(pullRequest) ||
        !project
      )
        return [];
      step = {
        store: context.store,
        namespace: config.id,
        proposalId,
        repository: source.hub.repository,
        pullRequest,
        repositoryRoot: project.repositoryRoot,
        api: options.github ?? githubWorkflowTransport,
        account: source.authentication,
        ...(options.fetchRevisions
          ? { fetchRevisions: options.fetchRevisions }
          : {}),
      };
    } catch {
      return [`PR #${pullRequest}: risk evidence lane binding unavailable`];
    }
    const runBudgetMs = options.runBudgetMs ?? 60_000;
    const intervalMs = options.intervalMs ?? 30_000;
    let last: string | undefined;
    while (!outer.aborted) {
      const run = AbortSignal.any([outer, AbortSignal.timeout(runBudgetMs)]);
      let outcome: string;
      try {
        outcome = await (options.step ?? runNativePrRiskStep)({
          ...step,
          signal: run,
        });
      } catch {
        if (outer.aborted) break;
        outcome = "failed";
      }
      if (outcome !== "retained" && outcome !== "recorded" && outcome !== last)
        diagnostics.push(
          `PR #${pullRequest}: risk evidence ${outcome}; no risk recorded (evidence only)`,
        );
      last = outcome;
      if (stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(finish, intervalMs);
        function finish() {
          clearTimeout(timer);
          outer.removeEventListener("abort", finish);
          wake = () => {};
          resolve();
        }
        wake = finish;
        outer.addEventListener("abort", finish, { once: true });
      });
      if (stopped) break;
    }
    return diagnostics;
  }
}
