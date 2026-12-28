import { z } from "zod";
import { digest } from "./MultiProjectProtocol.js";
import {
  githubWorkflowTransport,
  type GithubWorkflowTransport,
} from "./OrchestrationGithubWorkflow.js";
import { readGitPrRisk, riskRevisionPattern } from "./OrchestrationPrRisk.js";
import type { WorkspaceStore } from "./OrchestrationWorkspaceContract.js";

type RiskAuthentication = NonNullable<Parameters<GithubWorkflowTransport>[4]>;
interface RiskPr {
  store: WorkspaceStore;
  namespace: string;
  repository: string;
  pullRequest: number;
  authentication: RiskAuthentication;
  signal: AbortSignal;
  github?: GithubWorkflowTransport;
}

const revision = z.string().regex(riskRevisionPattern);
const assessment = z.object({
  head: revision,
  target: revision,
  mergeBase: revision.nullable(),
  tier: z.enum(["low", "medium", "high"]),
  reason: z.string(),
});
const receipt = z.object({
  id: z.number().int().positive(),
  node_id: z.string().regex(/^IC_[A-Za-z0-9_-]+$/),
  body: z.string(),
  user: z.object({ login: z.string() }),
});
const record = z.array(
  z.discriminatedUnion("state", [
    assessment.extend({ state: z.literal("reserved") }),
    assessment.extend({
      state: z.literal("published"),
      commentId: receipt.shape.id,
      threadId: receipt.shape.node_id,
    }),
  ]),
);
const riskKey = (namespace: string, repository: string, pullRequest: number) =>
  `native-pr-risk/${digest([namespace, repository.toLowerCase(), pullRequest])}`;

export function recordedNativeRiskThreads(options: RiskPr): string[] {
  const key = riskKey(
    options.namespace,
    options.repository,
    options.pullRequest,
  );
  const prior = record.safeParse(options.store.read(key).value ?? []);
  if (!prior.success) {
    process.emitWarning("Invalid retained native PR risk evidence", {
      code: "SANDCASTLE_PR_RISK",
    });
    return [];
  }

  return prior.data.flatMap((row) =>
    row.state === "published" ? [row.threadId] : [],
  );
}

export function hasRecordedNativeRiskHead(
  options: Pick<RiskPr, "store" | "namespace" | "repository" | "pullRequest">,
  head: string,
  target?: string,
  publishedOnly = false,
): boolean {
  const { store, namespace, repository, pullRequest } = options;
  const prior = record.safeParse(
    store.read(riskKey(namespace, repository, pullRequest)).value ?? [],
  );
  return (
    prior.success &&
    prior.data.some(
      (row) =>
        row.head === head &&
        (target === undefined || row.target === target) &&
        (!publishedOnly || row.state === "published"),
    )
  );
}

async function classifyRevision(
  repositoryRoot: string,
  binding: { head: string; target: string },
  signal: AbortSignal,
): Promise<z.infer<typeof assessment>> {
  const { tier, reason, mergeBase } = await readGitPrRisk(
    repositoryRoot,
    binding.target,
    binding.head,
    signal,
  );
  return { ...binding, mergeBase, tier, reason };
}

export async function recordNativePrRisk(
  options: RiskPr & {
    repositoryRoot: string;
    headBranch: string;
    targetBranch: string;
    expectedHead?: string;
    canPublish?: () => boolean;
    beforeComment?: (signal: AbortSignal) => unknown;
  },
): Promise<string[]> {
  const { store, repository, pullRequest, authentication } = options;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]);
  const api = options.github ?? githubWorkflowTransport;
  const endpoint = `repos/${repository}`;
  const key = riskKey(options.namespace, repository, pullRequest);
  const remoteRepo = z.object({
    full_name: z
      .string()
      .refine((name) => name.toLowerCase() === repository.toLowerCase()),
  });
  const current = async () => {
    const pr = z
      .object({
        number: z.literal(pullRequest),
        state: z.literal("open"),
        merged: z.literal(false),
        head: z.object({
          sha: revision,
          ref: z.literal(options.headBranch),
          repo: remoteRepo,
        }),
        base: z.object({
          sha: revision,
          ref: z.literal(options.targetBranch),
          repo: remoteRepo,
        }),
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
    return { head: pr.head.sha, target: pr.base.sha };
  };
  let threads: string[] = [];
  try {
    const held = store.read(key);
    let prior = record.parse(held.value ?? []);
    let version = held.version;
    threads = prior.flatMap((row) =>
      row.state === "published" ? [row.threadId] : [],
    );
    signal.throwIfAborted();
    const comments = `${endpoint}/issues/${pullRequest}/comments`;
    const matches = (
      candidate: z.infer<typeof receipt>,
      evidence: z.infer<typeof assessment>,
    ) =>
      candidate.body === riskBody(key, evidence) &&
      candidate.user.login.toLowerCase() ===
        authentication.account.toLowerCase();
    if (prior.some((row) => row.state === "reserved")) {
      const rows: z.infer<typeof receipt>[] = [];
      let complete = false;
      for (let page = 1; page <= 5; page++) {
        const batch = z
          .array(z.unknown())
          .parse(
            await api(
              `${comments}?per_page=100&page=${page}`,
              "GET",
              undefined,
              signal,
              authentication,
            ),
          );
        for (const row of batch) {
          const parsed = receipt.safeParse(row);
          if (parsed.success) rows.push(parsed.data);
        }
        if (batch.length < 100) {
          complete = true;
          break;
        }
      }
      const reconciled = complete
        ? prior.map((row) => {
            if (row.state === "published") return row;
            const candidates = rows.filter((candidate) =>
              matches(candidate, row),
            );
            return candidates.length === 1
              ? published(row, candidates[0]!)
              : row;
          })
        : prior;
      if (
        reconciled.some((row, index) => row !== prior[index]) &&
        store.compareAndSwap(key, version, reconciled, {
          kind: "native-pr-risk-reconciled",
          at: new Date().toISOString(),
        })
      ) {
        prior = reconciled;
        version++;
      }
    }
    threads = prior.flatMap((row) =>
      row.state === "published" ? [row.threadId] : [],
    );
    if (options.canPublish && !options.canPublish()) return threads;
    const binding = await current();
    if (options.expectedHead && binding.head !== options.expectedHead)
      throw new Error("PR head changed before risk reporting");
    if (
      prior.some(
        ({ head, target }) =>
          head === binding.head && target === binding.target,
      )
    )
      return threads;
    const evidence = await classifyRevision(
      options.repositoryRoot,
      binding,
      signal,
    );
    await options.beforeComment?.(signal);
    const latest = await current();
    if (latest.head !== binding.head || latest.target !== binding.target)
      throw new Error("PR revision changed before risk reporting");
    if (options.canPublish && !options.canPublish()) return threads;
    signal.throwIfAborted();
    if (
      !store.compareAndSwap(
        key,
        version,
        [...prior, { ...evidence, state: "reserved" }],
        {
          kind: "native-pr-risk-reserved",
          at: new Date().toISOString(),
        },
      )
    )
      return threads;
    const body = riskBody(key, evidence);
    const comment = receipt.parse(
      await api(comments, "POST", { body }, signal, authentication),
    );
    if (!matches(comment, evidence))
      throw new Error("Risk evidence comment receipt did not match");
    threads.push(comment.node_id);
    if (
      !store.compareAndSwap(
        key,
        version + 1,
        [...prior, published(evidence, comment)],
        {
          kind: "native-pr-risk-published",
          at: new Date().toISOString(),
        },
      )
    )
      throw new Error("Risk evidence receipt could not be recorded");
  } catch {
    // An uncertain comment write is never replayed; metadata cannot gate delivery.
    if (!options.signal.aborted)
      process.emitWarning(
        `Sandcastle PR risk evidence could not be confirmed for ${repository}#${pullRequest}; inspect the retained evidence.`,
        { code: "SANDCASTLE_PR_RISK" },
      );
  }
  return threads;
}

function riskBody(key: string, evidence: z.infer<typeof assessment>): string {
  const { head, target, mergeBase, tier, reason } = evidence;
  return [
    `<!-- sandcastle-pr-risk:${digest([key, { head, target }])} -->`,
    `**Sandcastle PR risk: ${tier}** — ${reason}.`,
    `Head: \`${head}\`; target: \`${target}\`; merge base: ${mergeBase ? `\`${mergeBase}\`` : "unavailable"}.`,
    "Host-generated, label-only evidence for this revision; not approval, review, or validation.",
  ].join("\n\n");
}

function published(
  evidence: z.infer<typeof assessment>,
  comment: z.infer<typeof receipt>,
) {
  return {
    ...evidence,
    state: "published" as const,
    commentId: comment.id,
    threadId: comment.node_id,
  };
}

/** Match only durable receipts or provider identities that verify a reservation. */
export async function findCapturedNativeRiskThreads(
  options: RiskPr,
  captured: readonly string[],
): Promise<string[]> {
  const ids = captured.filter(
    (id) => receipt.shape.node_id.safeParse(id).success,
  );
  if (!ids.length) return [];
  const key = riskKey(
    options.namespace,
    options.repository,
    options.pullRequest,
  );
  const prior = record.parse(options.store.read(key).value ?? []);
  const publishedIds = new Set(
    prior.flatMap((row) => (row.state === "published" ? [row.threadId] : [])),
  );
  const known = ids.filter((id) => publishedIds.has(id));
  if (known.length) return known;
  const reserved = prior.filter((row) => row.state === "reserved");
  if (!reserved.length) return [];
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]);
  const api = options.github ?? githubWorkflowTransport;
  const matches: string[] = [];
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    const response = z
      .object({
        data: z.object({
          nodes: z
            .array(
              z
                .object({
                  id: receipt.shape.node_id,
                  body: z.string(),
                  author: z.object({ login: z.string() }).nullable(),
                  issue: z.object({
                    number: z.number(),
                    repository: z.object({ nameWithOwner: z.string() }),
                  }),
                })
                .nullable(),
            )
            .length(batch.length),
        }),
      })
      .parse(
        await api(
          "graphql",
          "POST",
          {
            query:
              "query($ids:[ID!]!){nodes(ids:$ids){... on IssueComment{id body author{login} issue{number repository{nameWithOwner}}}}}",
            variables: { ids: batch },
          },
          signal,
          options.authentication,
        ),
      );
    for (const [index, node] of response.data.nodes.entries()) {
      if (node === null) continue;
      if (node.id !== batch[index])
        throw new Error(
          "PR comment identity changed during risk reconciliation",
        );
      if (
        node.issue.number === options.pullRequest &&
        node.issue.repository.nameWithOwner.toLowerCase() ===
          options.repository.toLowerCase() &&
        node.author?.login.toLowerCase() ===
          options.authentication.account.toLowerCase() &&
        reserved.some((row) => node.body === riskBody(key, row))
      )
        matches.push(node.id);
    }
  }
  return matches;
}
