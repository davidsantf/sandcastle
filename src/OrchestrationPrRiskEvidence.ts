import { z } from "zod";
import { digest } from "./MultiProjectProtocol.js";
import {
  githubWorkflowTransport,
  type GithubWorkflowTransport,
} from "./OrchestrationGithubWorkflow.js";
import { readGitPrRisk, riskRevisionPattern } from "./OrchestrationPrRisk.js";
import type { WorkspaceStore } from "./OrchestrationWorkspaceContract.js";

type RiskAuthentication = NonNullable<Parameters<GithubWorkflowTransport>[4]>;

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

export async function recordNativePrRisk(options: {
  store: WorkspaceStore;
  namespace: string;
  repository: string;
  repositoryRoot: string;
  pullRequest: number;
  headBranch: string;
  targetBranch: string;
  expectedHead?: string;
  authentication: RiskAuthentication;
  signal: AbortSignal;
  github?: GithubWorkflowTransport;
  canPublish?: () => boolean;
  beforeComment?: () => void | Promise<void>;
}): Promise<string[]> {
  const { store, signal, repository, pullRequest, authentication } = options;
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
    const prior = record.parse(held.value ?? []);
    threads = prior.flatMap((row) =>
      row.state === "published" ? [row.threadId] : [],
    );
    signal.throwIfAborted();
    const binding = await current();
    if (options.expectedHead && binding.head !== options.expectedHead)
      throw new Error("PR head changed before risk reporting");
    const index = prior.findIndex(
      ({ head, target }) => head === binding.head && target === binding.target,
    );
    const retained = prior[index];
    if (retained?.state === "published") return threads;
    const evidence =
      retained ??
      (await classifyRevision(options.repositoryRoot, binding, signal));
    const body = [
      `<!-- sandcastle-pr-risk:${digest([key, binding])} -->`,
      `**Sandcastle PR risk: ${evidence.tier}** — ${evidence.reason}.`,
      `Head: \`${binding.head}\`; target: \`${binding.target}\`; merge base: ${evidence.mergeBase ? `\`${evidence.mergeBase}\`` : "unavailable"}.`,
      "Host-generated, label-only evidence for this revision; not approval, review, or validation.",
    ].join("\n\n");
    const comments = `${endpoint}/issues/${pullRequest}/comments`;
    const matches = (candidate: z.infer<typeof receipt>) =>
      candidate.body === body &&
      candidate.user.login.toLowerCase() ===
        authentication.account.toLowerCase();
    let comment: z.infer<typeof receipt> | undefined;
    let version = held.version;
    if (retained) {
      // A lost response can only be recovered by readback, never by posting again.
      const candidates: z.infer<typeof receipt>[] = [];
      for (let page = 1; page <= 5; page++) {
        const rows = z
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
        for (const row of rows) {
          const parsed = receipt.safeParse(row);
          if (parsed.success && matches(parsed.data))
            candidates.push(parsed.data);
        }
        if (rows.length < 100) {
          if (candidates.length === 1) comment = candidates[0];
          break;
        }
      }
    } else {
      await options.beforeComment?.();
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
      version++;
      comment = receipt.parse(
        await api(comments, "POST", { body }, signal, authentication),
      );
    }
    if (!comment || !matches(comment))
      throw new Error("Risk evidence comment receipt did not match");
    threads.push(comment.node_id);
    const completed = {
      ...evidence,
      state: "published" as const,
      commentId: comment.id,
      threadId: comment.node_id,
    };
    if (
      !store.compareAndSwap(
        key,
        version,
        retained
          ? prior.map((row, position) => (position === index ? completed : row))
          : [...prior, completed],
        {
          kind: "native-pr-risk-published",
          at: new Date().toISOString(),
        },
      )
    )
      throw new Error("Risk evidence receipt could not be recorded");
  } catch {
    // An uncertain comment write is never replayed; metadata cannot gate delivery.
    if (!signal.aborted)
      process.emitWarning(
        `Sandcastle PR risk evidence could not be confirmed for ${repository}#${pullRequest}; inspect the retained evidence.`,
        { code: "SANDCASTLE_PR_RISK" },
      );
  }
  return threads;
}
