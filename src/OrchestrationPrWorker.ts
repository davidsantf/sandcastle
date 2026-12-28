import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import os from "node:os";
import { z } from "zod";
import { digest, humanStop } from "./MultiProjectProtocol.js";
import {
  readNativeDispatchBinding,
  type WorkspaceNativeTickContext,
} from "./OrchestrationNativeDispatch.js";
import {
  prFollowupKey,
  prFollowupRecordSchema,
  runWorkspacePrFollowup,
  InterruptedNativePrPreflight,
  StaleNativePrHandoff,
} from "./OrchestrationPrFollowup.js";
import {
  githubWorkflowTransport,
  type GithubWorkflowTransport,
} from "./OrchestrationGithubWorkflow.js";
import { createGithubAccountEnvironment } from "./OrchestrationGithubAccount.js";
import {
  capturedNativeThreadIds,
  readNativePrThreadPlan,
  settleNativePrFeedback,
  structuredNativeThreadIds,
} from "./OrchestrationPrFeedbackEffects.js";
import { checkNativePrFeedback } from "./OrchestrationPrFollowup.js";
import { MultiProjectJournal } from "./MultiProjectJournal.js";
import { evaluateOrchestrationFocus } from "./OrchestrationFocus.js";
import {
  findCapturedNativeRiskThreads,
  hasRecordedNativeRiskHead,
  recordNativePrRisk,
  recordedNativeRiskThreads,
} from "./OrchestrationPrRiskEvidence.js";
import type { run } from "./run.js";

const observerResult = z
  .object({
    schemaVersion: z.literal(1),
    outcome: z.enum([
      "handed_off",
      "waiting",
      "interrupted",
      "acknowledged",
      "merged",
      "one_pass",
    ]),
    feedback: z.record(z.string(), z.unknown()),
  })
  .passthrough();
const watchSchema = z.object({
  configurationDigest: z.string(),
  proposalId: z.string(),
  pullRequest: z.number(),
  state: z.enum([
    "observing",
    "handoff",
    "work",
    "effects",
    "blocked",
    "interrupted",
  ]),
  childPid: z.number().int().positive().optional(),
  observerHostname: z.string().optional(),
  operationId: z.string().uuid().optional(),
  observedHead: z.string().optional(),
  observedTarget: z.string().optional(),
  deferRiskUntilObservation: z.boolean().optional(),
  repairLocalHead: z.string().optional(),
  repairReason: z.string().optional(),
  handoff: z.record(z.string(), z.unknown()).optional(),
  pendingAcknowledgment: z.record(z.string(), z.unknown()).optional(),
  failures: z.array(z.string()),
  diagnostic: z.string().optional(),
});
export const prWorkerKey = (namespace: string, proposalId: string) =>
  `native-pr-worker/${digest([namespace, proposalId])}`;

export function decodeNativePrObservation(stdout: string) {
  for (const match of stdout.matchAll(/^\s*\{/gm)) {
    let value: unknown;
    try {
      value = JSON.parse(stdout.slice(match.index).trim());
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    const result = observerResult.safeParse(value);
    if (result.success) return { ...result.data, nativeText: stdout };
  }
  throw new Error(
    "Native PR observer returned no complete structured result; acknowledgment outcome remains unknown",
  );
}

export type NativePrObserver = (request: {
  url: string;
  account: string;
  signal: AbortSignal;
  environment: NodeJS.ProcessEnv;
  acknowledgment?: Record<string, unknown>;
  acknowledgmentOnly?: boolean;
  ignoredThreadIds?: readonly string[];
  spawned(pid: number): void;
}) => Promise<ReturnType<typeof decodeNativePrObservation>>;

/** One native observer process owns polling; the worker never runs a parallel PR poller. */
export const observeNativePr: NativePrObserver = async (request) => {
  await new Promise<void>((resolve, reject) => {
    execFile(
      "git",
      ["rev-parse", "--git-dir"],
      { cwd: os.tmpdir(), windowsHide: true },
      (error) => {
        if (error?.code === 128) resolve();
        else
          reject(
            new Error(
              "Native PR observer requires a verified non-repository working directory",
            ),
          );
      },
    );
  });
  const args = [
    "finish-pr",
    request.url,
    "--json",
    "--github-account",
    request.account,
    "--review-comments",
    "fix",
    "--full-instructions",
  ];
  for (const thread of request.ignoredThreadIds ?? [])
    args.push("--ignored-thread", thread);
  if (request.acknowledgment) {
    const ack = z
      .object({
        snapshotToken: z.string(),
        completedThreadIds: z.array(z.union([z.string(), z.number()])),
        deferredThreadIds: z.array(z.union([z.string(), z.number()])),
        ownReplies: z.array(
          z.object({
            threadId: z.union([z.string(), z.number()]),
            commentId: z.union([z.string(), z.number()]),
          }),
        ),
        policyKeys: z.array(z.string()).optional(),
      })
      .parse(request.acknowledgment);
    args.push("--acknowledge-snapshot", ack.snapshotToken);
    if (request.acknowledgmentOnly) args.push("--ack-only");
    for (const thread of ack.completedThreadIds)
      args.push("--completed-thread", String(thread));
    for (const thread of ack.deferredThreadIds)
      args.push("--deferred-thread", String(thread));
    for (const reply of ack.ownReplies)
      args.push("--own-reply", `${reply.threadId}:${reply.commentId}`);
    for (const policy of ack.policyKeys ?? [])
      args.push("--acknowledged-policy", policy);
  }
  return new Promise((resolve, reject) => {
    // Outside the source repository, Agency observes only; it cannot mechanically merge/push a target update.
    const child = spawn(
      process.platform === "win32" ? "agency.exe" : "agency",
      args,
      {
        cwd: os.tmpdir(),
        env: request.environment,
        signal: request.signal,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    let failure: Error | undefined;
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (Buffer.byteLength(output) > 8 * 1024 * 1024) {
        failure = new Error(
          "Native PR evidence exceeded bounded transport; retain journal for reconciliation",
        );
        child.kill();
      }
    });
    child.stderr.resume();
    child.on("spawn", () => {
      try {
        if (!child.pid) throw new Error("Native observer PID unavailable");
        request.spawned(child.pid);
      } catch (error) {
        failure =
          error instanceof Error
            ? error
            : new Error("Observer ownership persistence failed");
        child.kill();
      }
    });
    child.on("error", (error) => {
      failure = error;
    });
    child.on("close", (code) => {
      if (failure) {
        reject(failure);
        return;
      }
      if (code !== 0 && code !== 76) {
        reject(
          new Error(
            `Native PR observer exited ${code}; no acknowledgment inferred`,
          ),
        );
        return;
      }
      try {
        resolve(decodeNativePrObservation(output));
      } catch (error) {
        reject(error);
      }
    });
  });
};

function processGone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH")
      return true;
    return false;
  }
}

export async function runWorkspacePrWorker(
  context: WorkspaceNativeTickContext,
  proposalId: string,
  options: {
    github?: GithubWorkflowTransport;
    invoke?: typeof run;
    observe?: NativePrObserver;
    push?: (
      revision: string,
      branch: string,
      signal: AbortSignal,
    ) => Promise<void>;
    checkFeedback?: typeof checkNativePrFeedback;
  } = {},
) {
  if (!context.journalPath)
    throw new Error("Worker PR loop requires canonical durable workspace");
  const { configuration: config, store } = context;
  const signal = context.settlementSignal ?? context.signal;
  const controlGuard = store
    .guards?.()
    .find((guard) => guard.key.startsWith("service-control/"));
  const controlChanged = () => {
    if (!controlGuard) return false;
    const current = store.read(controlGuard.key);
    return (
      current.version !== controlGuard.version ||
      digest(current.value) !== controlGuard.valueDigest
    );
  };
  const { proposal, task, catalog } = readNativeDispatchBinding(
    store,
    config.id,
    proposalId,
  );
  const source = config.discovery.find(
    (value) => value.id === proposal.source.sourceId,
  );
  const rule = config.runtime.changeRequests?.find(
    (value) => value.sourceId === source?.id,
  );
  if (
    source?.hub.kind !== "github" ||
    source.authentication?.kind !== "github-cli"
  )
    throw new Error(
      "Worker PR observation requires the exact GitHub source account",
    );
  const authentication = source.authentication;
  const api = options.github ?? githubWorkflowTransport;
  const endpoint = `repos/${source.hub.repository}`;
  const journal = new MultiProjectJournal(context.journalPath);
  let pullRequest: number | undefined;
  try {
    pullRequest = journal
      .states(catalog.id)
      .find(
        (state) => state.key === `${task.projectId}:${task.id}`,
      )?.pullRequest;
  } finally {
    journal.close();
  }
  if (!pullRequest || !rule?.followup?.pullRequests.includes(pullRequest))
    return { state: "disabled" as const };
  const riskPr = {
    store,
    namespace: config.id,
    repository: source.hub.repository,
    pullRequest,
    authentication,
    signal: context.signal,
    github: api,
  };
  const lateRiskThreads = new Set<string>();
  const key = prWorkerKey(config.id, proposalId);
  const previous = store.read(key);
  let version = previous.version;
  let watch =
    previous.value === null
      ? {
          configurationDigest: digest(config),
          proposalId,
          pullRequest,
          state: "interrupted" as const,
          failures: [],
        }
      : watchSchema.parse(previous.value);
  if (watch.configurationDigest !== digest(config))
    throw new Error(
      "Retained PR worker policy changed; explicit reconciliation required",
    );
  if (
    watch.state === "observing" &&
    (!watch.childPid ||
      watch.observerHostname !== os.hostname() ||
      !processGone(watch.childPid))
  )
    throw new Error(
      "Prior native PR observer may still be alive; refuse a second owner",
    );
  const write = () => {
    if (
      !store.compareAndSwap(key, version, watch, {
        kind: `native-pr-worker-${watch.state}`,
        at: new Date().toISOString(),
      })
    )
      throw new Error("Worker PR cursor ownership changed");
    version++;
  };
  const restartObservation = () => {
    const {
      operationId: _discarded,
      handoff: _snapshot,
      repairLocalHead: _repairHead,
      repairReason: _repairReason,
      ...cursor
    } = watch;
    watch = { ...cursor, state: "interrupted" };
    write();
  };
  const current = async () =>
    z
      .object({
        state: z.literal("open"),
        merged: z.literal(false),
        draft: z.boolean(),
        mergeable: z.boolean().nullable(),
        head: z.object({
          sha: z.string(),
          ref: z.literal(task.branch),
          repo: z.object({
            full_name: z.literal(
              source.hub.kind === "github" ? source.hub.repository : "",
            ),
          }),
        }),
        base: z.object({ sha: z.string(), ref: z.literal(rule.targetBranch) }),
      })
      .parse(
        await api(
          `${endpoint}/pulls/${pullRequest}`,
          "GET",
          undefined,
          signal,
          authentication,
        ),
      );
  const command = (input: Record<string, unknown>) =>
    runWorkspacePrFollowup(
      context.journalPath!,
      {
        proposalId,
        operationId: watch.operationId!,
        ...input,
      },
      {
        context,
        signal,
        github: api,
        invoke: options.invoke,
        push: options.push,
        checkFeedback: options.checkFeedback,
      },
    );
  const reportRisk = (expectedHead: string) =>
    recordNativePrRisk({
      ...riskPr,
      repositoryRoot: catalog.projects[0]!.repositoryRoot,
      headBranch: task.branch,
      targetBranch: rule.targetBranch,
      expectedHead,
      canPublish: () =>
        evaluateOrchestrationFocus(config.focus, {
          projectId: task.projectId,
          action: "publish-pr",
          ...proposal.source.scope,
        }).allowed && !controlChanged(),
      beforeComment: async (riskSignal) => {
        const issue = z
          .object({
            state: z.literal("open"),
            labels: z.array(z.object({ name: z.string() })),
          })
          .parse(
            await api(
              `${endpoint}/issues/${proposal.source.id}`,
              "GET",
              undefined,
              riskSignal,
              authentication,
            ),
          );
        if (
          humanStop([...task.labels, ...issue.labels.map(({ name }) => name)])
        )
          throw new Error("Issue requires human intervention");
      },
    });
  const reportWithObservationBackoff = (head: string) => {
    watch = { ...watch, deferRiskUntilObservation: true };
    write();
    return reportRisk(head);
  };
  try {
    for (;;) {
      if (controlChanged())
        return {
          state: "paused" as const,
          diagnostic:
            "Service control changed; admitted phase settled, no new work admitted",
        };
      signal.throwIfAborted();
      if (watch.state === "blocked") {
        if (
          watch.observedHead &&
          !hasRecordedNativeRiskHead(
            riskPr,
            watch.observedHead,
            watch.observedTarget,
          )
        )
          await reportRisk(watch.observedHead);
        return { state: watch.state, diagnostic: watch.diagnostic };
      }
      if (
        watch.state === "handoff" &&
        watch.handoff?.outcome === "handed_off"
      ) {
        if (!watch.operationId || !watch.observedHead)
          throw new Error("Native handoff lacks its exact admission cursor");
        const existing = store.read(
          prFollowupKey(config.id, proposalId, watch.operationId),
        );
        if (existing.value === null) {
          const fresh = await current();
          if (controlChanged()) continue;
          if (
            fresh.head.sha !== watch.observedHead ||
            (watch.observedTarget !== undefined &&
              fresh.base.sha !== watch.observedTarget)
          ) {
            restartObservation();
            continue;
          }
          let own: string[];
          try {
            own = await findCapturedNativeRiskThreads(
              riskPr,
              structuredNativeThreadIds(watch.handoff),
            );
          } catch {
            if (controlChanged()) continue;
            return {
              state: "waiting" as const,
              diagnostic:
                "Risk comment identity could not be confirmed; exact native handoff retained for the next pass",
            };
          }
          if (controlChanged()) continue;
          if (own.length) {
            if (own.some((id) => lateRiskThreads.has(id)))
              throw new Error(
                "Native observer returned an explicitly ignored risk comment",
              );
            own.forEach((id) => lateRiskThreads.add(id));
            // Obtain a fresh native snapshot for the remaining threads, not a locally edited token.
            restartObservation();
            continue;
          }
          try {
            await command({
              action: "begin",
              expectedHead: fresh.head.sha,
              targetRevision: fresh.base.sha,
              handoff: watch.handoff,
              ...(watch.repairLocalHead
                ? { localHead: watch.repairLocalHead }
                : {}),
              plan: `Evaluate every native conflict/review finding against the approved PR scope. Preserve existing source changes. Resolve only reported target conflicts by merging the target, fix in-scope defects, run registered acceptance and obtain a fresh separate native review before ordinary publication. No PR merge, ready transition or auto-merge.\n${watch.repairReason ?? ""}`,
            });
          } catch (error) {
            if (error instanceof StaleNativePrHandoff) {
              if (!controlChanged()) restartObservation();
              continue;
            }
            if (error instanceof InterruptedNativePrPreflight) {
              if (controlChanged()) continue;
              return {
                state: "interrupted" as const,
                diagnostic:
                  "Native admission preflight interrupted before any repair reservation; exact handoff and acknowledgment retained",
              };
            }
            if (
              !(
                error instanceof Error &&
                error.message.includes("cycle limit reached")
              )
            )
              throw error;
            watch = { ...watch, state: "blocked", diagnostic: error.message };
            write();
            return { state: watch.state, diagnostic: watch.diagnostic };
          }
        }
        watch = { ...watch, state: "work" };
        write();
        continue;
      }
      if (watch.state === "work" || watch.state === "effects") {
        const workKey = prFollowupKey(
          config.id,
          proposalId,
          watch.operationId!,
        );
        const record = prFollowupRecordSchema.parse(store.read(workKey).value);
        if (record.state === "blocked" && record.revision) {
          const review = z
            .object({
              kind: z.literal("completed"),
              findings: z.array(z.string()),
            })
            .safeParse(record.review);
          const validation = z
            .object({
              state: z.literal("failed"),
              evaluatedScope: z.number().positive(),
            })
            .safeParse(record.validation);
          if (
            (review.success && review.data.findings.length) ||
            validation.success
          ) {
            const reason = review.success
              ? review.data.findings.join("\n")
              : JSON.stringify(record.validation);
            const signature = digest(
              reason.replace(/\b[a-f0-9]{7,64}\b|\b\d+\b/gi, "#").trim(),
            );
            if (watch.failures.includes(signature)) {
              watch = {
                ...watch,
                state: "blocked",
                diagnostic:
                  "Repeated normalized post-PR failure; scoped human investigation required",
              };
              write();
              return { state: watch.state, diagnostic: watch.diagnostic };
            }
            watch = {
              ...watch,
              state: "handoff",
              operationId: randomUUID(),
              failures: [...watch.failures, signature],
              repairLocalHead: record.revision,
              repairReason: `Address actual retained local validation/review evidence:\n${reason}`,
            };
            write();
            continue;
          }
        }
        if (record.state === "reserved") {
          if (record.candidateReuse) {
            await command({
              action: "review",
              revision: record.candidateReuse.revision,
            });
            continue;
          }
          await command({ action: "plan" });
          continue;
        }
        if (record.state === "planned") {
          if (capturedNativeThreadIds(record.handoff).length)
            readNativePrThreadPlan(record.handoff, record.nativePlan);
          await command({ action: "fix" });
          continue;
        }
        if (record.state === "fixed") {
          await command({ action: "review", revision: record.revision });
          continue;
        }
        if (record.state === "reviewed" || record.state === "push-reserved") {
          await command({ action: "push", revision: record.revision });
          continue;
        }
        if (record.state === "pushed") {
          if (
            z
              .object({ snapshotToken: z.string() })
              .safeParse(record.handoff.feedback).success
          ) {
            watch = { ...watch, state: "effects" };
            write();
            const acknowledgment = await settleNativePrFeedback({
              context,
              proposalId,
              operationId: watch.operationId!,
              repository: source.hub.repository,
              pullRequest,
              revision: record.revision!,
              account: authentication,
              draft: record.draft ?? rule.draft,
              issueId: proposal.source.id,
              handoff: record.handoff,
              nativePlan: record.nativePlan,
              api,
              check: options.checkFeedback,
            });
            watch = { ...watch, pendingAcknowledgment: acknowledgment };
            write();
          }
          watch = { ...watch, state: "interrupted" };
          write();
        } else {
          watch = {
            ...watch,
            state: "blocked",
            diagnostic: `Post-PR ${record.state}: retained phase/usage evidence requires reconciliation; never replay admitted work`,
          };
          write();
          return { state: watch.state, diagnostic: watch.diagnostic };
        }
      }
      const pr = await current();
      const acknowledgmentOnly = watch.pendingAcknowledgment !== undefined;
      const ignoredThreadIds =
        acknowledgmentOnly || watch.deferRiskUntilObservation
          ? recordedNativeRiskThreads(riskPr)
          : await reportWithObservationBackoff(pr.head.sha);
      if (controlChanged())
        return {
          state: "paused" as const,
          diagnostic: "Service control changed; no new PR observation admitted",
        };
      if (context.signal.aborted)
        return {
          state: "interrupted" as const,
          diagnostic:
            "Worker execution window ended before observation; feedback settlement and any pending acknowledgment are retained",
        };
      const environment = options.observe
        ? {}
        : await createGithubAccountEnvironment(authentication)(context.signal)
            .catch((error: unknown) => {
              if (!context.signal.aborted) throw error;
              return null;
            });
      if (controlChanged())
        return {
          state: "paused" as const,
          diagnostic: "Service control changed; no new PR observation admitted",
        };
      if (environment === null || context.signal.aborted)
        return {
          state: "interrupted" as const,
          diagnostic:
            "Worker execution window ended during observer setup; exact acknowledgment retained",
        };
      const {
        childPid: _previousPid,
        observerHostname: _previousHost,
        ...nextObservation
      } = watch;
      watch = {
        ...nextObservation,
        state: "observing",
        observedHead: pr.head.sha,
        observedTarget: pr.base.sha,
      };
      write();
      const result = await (options.observe ?? observeNativePr)({
        url: `https://github.com/${source.hub.repository}/pull/${pullRequest}`,
        account: authentication.account,
        signal: context.signal,
        environment,
        acknowledgment: watch.pendingAcknowledgment,
        acknowledgmentOnly,
        ignoredThreadIds: [
          ...new Set([...ignoredThreadIds, ...lateRiskThreads]),
        ],
        spawned(pid) {
          const { deferRiskUntilObservation: defer, ...cursor } = watch;
          watch = {
            ...cursor,
            ...(acknowledgmentOnly && defer
              ? { deferRiskUntilObservation: defer }
              : {}),
            childPid: pid,
            observerHostname: os.hostname(),
          };
          write();
        },
      });
      if (controlChanged())
        return {
          state: "paused" as const,
          diagnostic:
            "Observation ended after control change; retained native journal/acknowledgment is authoritative",
        };
      if (watch.operationId) {
        const completed = prFollowupRecordSchema.parse(
          store.read(prFollowupKey(config.id, proposalId, watch.operationId))
            .value,
        );
        if (completed.state === "pushed")
          await command({
            action: "acknowledge",
            ...(watch.pendingAcknowledgment
              ? { acknowledgment: watch.pendingAcknowledgment }
              : {}),
            receipt: result,
          });
      }
      if (
        watch.pendingAcknowledgment &&
        result.feedback.acknowledgedSnapshotToken ===
          watch.pendingAcknowledgment.snapshotToken
      ) {
        const { pendingAcknowledgment: _, ...settled } = watch;
        watch = settled;
      }
      const {
        repairLocalHead: _repairHead,
        repairReason: _repairReason,
        ...settledWatch
      } = watch;
      watch = {
        ...settledWatch,
        state: result.outcome === "handed_off" ? "handoff" : "interrupted",
        handoff: result,
        ...(result.outcome === "handed_off"
          ? { operationId: randomUUID() }
          : {}),
      };
      write();
      if (
        acknowledgmentOnly &&
        result.outcome === "handed_off" &&
        !watch.pendingAcknowledgment &&
        !watch.deferRiskUntilObservation
      ) {
        await reportWithObservationBackoff(pr.head.sha);
        if (context.signal.aborted && !controlChanged())
          return {
            state: "interrupted" as const,
            diagnostic:
              "Native acknowledgment settled; exact new handoff retained",
          };
        if (
          !controlChanged() &&
          hasRecordedNativeRiskHead(riskPr, pr.head.sha, pr.base.sha, true)
        ) {
          const { deferRiskUntilObservation: _, ...cursor } = watch;
          watch = cursor;
          write();
        }
      }
      if (
        acknowledgmentOnly &&
        result.outcome === "acknowledged" &&
        !watch.pendingAcknowledgment &&
        !["completed", "abandoned"].includes(
          String(result.feedback.pullRequestStatus),
        )
      ) {
        if (context.signal.aborted)
          return {
            state: "interrupted" as const,
            diagnostic:
              "Native acknowledgment settled; observation resumes next pass",
          };
        continue;
      }
      if (result.outcome !== "handed_off")
        return {
          state: result.outcome,
          diagnostic: "Native observation ended; PR is not declared complete",
        };
    }
  } catch (error) {
    if (
      controlChanged() &&
      context.signal.aborted &&
      watch.state === "observing" &&
      watch.childPid &&
      processGone(watch.childPid)
    )
      return {
        state: "paused" as const,
        diagnostic:
          "Paused native observer exited; retained journal is resumable",
      };
    if (
      signal.aborted &&
      watch.state === "observing" &&
      (!watch.childPid || processGone(watch.childPid))
    ) {
      watch = {
        ...watch,
        state: "interrupted",
        diagnostic:
          "Worker execution window ended; native observer exited, exact pending acknowledgment retained",
      };
      write();
      return { state: watch.state, diagnostic: watch.diagnostic };
    }
    throw error;
  }
}
