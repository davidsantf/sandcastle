import { z } from "zod";
import { digest, humanStop } from "./MultiProjectProtocol.js";
import type { WorkspaceNativeTickContext } from "./OrchestrationNativeDispatch.js";
import {
  assertNativeFeedbackUnchanged,
  checkNativePrFeedback,
} from "./OrchestrationPrFollowup.js";
import type { GithubWorkflowTransport } from "./OrchestrationGithubWorkflow.js";
import { containsPublishableSecret } from "./OrchestrationPublicationSecrets.js";

const threadId = z.string().regex(/^(PRRT|IC|PRR)_[A-Za-z0-9_-]+$/);
const replyId = z.string().regex(/^(PRRC|IC|PRR)_[A-Za-z0-9_-]+$/);
const threadPlan = z.object({
  repairPlan: z.string().min(1),
  threads: z
    .array(
      z.strictObject({
        threadId,
        disposition: z.enum(["fix", "answer", "defer"]),
        response: z.string().trim().min(1).max(8000),
      }),
    )
    .max(200),
});
const effectsSchema = z.object({
  bindingDigest: z.string(),
  threads: z.array(
    z.object({
      threadId,
      disposition: z.enum(["fix", "answer", "defer"]),
      body: z.string(),
      state: z.enum([
        "pending",
        "reply-reserved",
        "replied",
        "resolution-reserved",
        "settled",
      ]),
      reply: z.object({ threadId: z.string(), commentId: replyId }).optional(),
    }),
  ),
});

export function capturedNativeThreadIds(handoff: Record<string, unknown>) {
  const feedback = z.record(z.string(), z.unknown()).parse(handoff.feedback);
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (threadId.safeParse(value).success) ids.add(String(value));
  };
  for (const key of [
    "changedThreadIds",
    "displayedThreadIds",
    "actionableThreadIds",
  ])
    if (Array.isArray(feedback[key]))
      for (const value of feedback[key]) add(value);
  const walk = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    for (const [key, nested] of Object.entries(value)) {
      if (key === "threadId") add(nested);
      else walk(nested);
    }
  };
  walk(feedback.newComments);
  walk(feedback.editedComments);
  walk(feedback.actionableThreads);
  const text =
    typeof handoff.text === "string" ? handoff.text : handoff.nativeText;
  if (typeof text === "string")
    for (const match of text.matchAll(
      /Thread(?: ID)?:\s*`?((?:PRRT|IC|PRR)_[A-Za-z0-9_-]+)/g,
    ))
      add(match[1]);
  // #120: the host's own readiness comment is never reviewer feedback.
  if (Array.isArray(handoff.hostOwnedThreadIds))
    for (const value of handoff.hostOwnedThreadIds) ids.delete(String(value));
  return [...ids].sort();
}

/** Every thread ID a native handoff references, before host-owned exclusion. */
export function referencedNativeThreadIds(handoff: Record<string, unknown>) {
  const { hostOwnedThreadIds: _hostOwned, ...raw } = handoff;
  return capturedNativeThreadIds(raw);
}

export function readNativePrThreadPlan(
  handoff: Record<string, unknown>,
  nativePlan: unknown,
) {
  const receipt = z
    .object({ kind: z.literal("completed"), artifact: z.string() })
    .parse(nativePlan);
  const plan = threadPlan.parse(JSON.parse(receipt.artifact));
  if (
    digest(plan.threads.map((thread) => thread.threadId).sort()) !==
    digest(capturedNativeThreadIds(handoff))
  )
    throw new Error(
      "Complete exact captured-thread plan required; no missing, duplicate or invented feedback",
    );
  return plan;
}

/** Performs only the captured, separately reviewed feedback batch; it never observes/polls or merges a PR. */
export async function settleNativePrFeedback(options: {
  context: WorkspaceNativeTickContext;
  proposalId: string;
  operationId: string;
  repository: string;
  pullRequest: number;
  revision: string;
  account: { kind: "github-cli"; account: string; allowedAccounts: string[] };
  issueId?: string;
  draft?: boolean;
  handoff: Record<string, unknown>;
  nativePlan: unknown;
  api: GithubWorkflowTransport;
  check?: typeof checkNativePrFeedback;
}) {
  const { context, account, api } = options;
  const { store, signal } = context;
  const feedback = z
    .object({ snapshotToken: z.string().min(1) })
    .parse(options.handoff.feedback);
  const plan = readNativePrThreadPlan(options.handoff, options.nativePlan);
  const captured = capturedNativeThreadIds(options.handoff);
  if (!captured.length)
    throw new Error(
      "Complete exact captured-thread plan required; no missing, duplicate or invented feedback",
    );
  const key = `native-pr-feedback-effects/${digest([context.configuration.id, options.proposalId, options.operationId])}`;
  const bindingDigest = digest({
    handoff: options.handoff,
    plan,
    revision: options.revision,
    account: account.account,
  });
  const initial = store.read(key);
  let version = initial.version;
  let effects: z.infer<typeof effectsSchema> =
    initial.value === null
      ? {
          bindingDigest,
          threads: plan.threads.map((thread) => ({
            threadId: thread.threadId,
            disposition: thread.disposition,
            body: `Reviewed on candidate \`${options.revision}\`.\n\n${thread.response}\n\n<!-- sandcastle-pr-feedback:${digest([key, thread.threadId])} -->\n\n<sub>🤖 AI-authored reply via <a href="https://eng.ms/docs/agency/cli/agency-finish-pr">Agency Finish PR</a>.</sub>`,
            state: "pending" as const,
          })),
        }
      : effectsSchema.parse(initial.value);
  if (effects.bindingDigest !== bindingDigest)
    throw new Error("Retained feedback effect binding changed");
  if (effects.threads.some((thread) => containsPublishableSecret(thread.body)))
    throw new Error(
      "Post-PR reply exceeds safe publication boundaries; secret-shaped content withheld",
    );
  const write = () => {
    if (
      !store.compareAndSwap(key, version, effects, {
        kind: "native-pr-feedback-effects",
        at: new Date().toISOString(),
      })
    )
      throw new Error("PR feedback effect ownership changed");
    version++;
  };
  write();
  const endpoint = `repos/${options.repository}`;
  const url = `https://github.com/${options.repository}/pull/${options.pullRequest}`;
  const replies = () =>
    effects.threads.flatMap((thread) => (thread.reply ? [thread.reply] : []));
  const check = async (
    ids: string[],
    ownReplies: ReturnType<typeof replies>,
  ) => {
    assertNativeFeedbackUnchanged(
      await (options.check ?? checkNativePrFeedback)(
        url,
        account.account,
        feedback.snapshotToken,
        signal,
        ids,
        ownReplies,
      ),
    );
    const pr = z
      .object({
        state: z.literal("open"),
        merged: z.literal(false),
        draft: z.literal(options.draft ?? true),
        head: z.object({ sha: z.literal(options.revision) }),
      })
      .parse(
        await api(
          `${endpoint}/pulls/${options.pullRequest}`,
          "GET",
          undefined,
          signal,
          account,
        ),
      );
    if (options.issueId) {
      const issue = z
        .object({
          state: z.literal("open"),
          labels: z.array(z.object({ name: z.string() })),
        })
        .parse(
          await api(
            `${endpoint}/issues/${options.issueId}`,
            "GET",
            undefined,
            signal,
            account,
          ),
        );
      if (humanStop(issue.labels.map((label) => label.name)))
        throw new Error("Issue requires human intervention");
    }
    return pr;
  };
  const comment = z.object({
    id: z.string(),
    databaseId: z.number(),
    body: z.string(),
    author: z.object({ login: z.string() }).nullable(),
  });
  const readReviewThread = async (id: string) => {
    const result = await api(
      "graphql",
      "POST",
      {
        query:
          "query($id:ID!){node(id:$id){... on PullRequestReviewThread{id isResolved pullRequest{number repository{nameWithOwner}} root:comments(first:1){nodes{databaseId}} comments(last:100){nodes{id databaseId body author{login}}}}}}",
        variables: { id },
      },
      signal,
      account,
    );
    const node = z
      .object({
        data: z.object({
          node: z.object({
            id: z.literal(id),
            isResolved: z.boolean(),
            pullRequest: z.object({
              number: z.literal(options.pullRequest),
              repository: z.object({
                nameWithOwner: z.literal(options.repository),
              }),
            }),
            comments: z.object({ nodes: z.array(comment).min(1) }),
            root: z.object({
              nodes: z.array(z.object({ databaseId: z.number() })).length(1),
            }),
          }),
        }),
      })
      .parse(result).data.node;
    return node;
  };
  const conversationComments = async () => {
    const all: { node_id: string; body: string; user: { login: string } }[] =
      [];
    for (let page = 1; page <= 20; page++) {
      const batch = z
        .array(
          z.object({
            node_id: z.string(),
            body: z.string(),
            user: z.object({ login: z.string() }),
          }),
        )
        .parse(
          await api(
            `${endpoint}/issues/${options.pullRequest}/comments?per_page=100&page=${page}`,
            "GET",
            undefined,
            signal,
            account,
          ),
        );
      all.push(...batch);
      if (batch.length < 100) return all;
    }
    throw new Error(
      "PR conversation evidence exceeds supported complete pagination; no negative-effect assumption",
    );
  };
  for (const thread of effects.threads) {
    signal.throwIfAborted();
    if (thread.state === "settled") continue;
    const review = thread.threadId.startsWith("PRRT_")
      ? await readReviewThread(thread.threadId)
      : undefined;
    if (thread.state === "reply-reserved") {
      const existing = review
        ? review.comments.nodes
            .filter(
              (value) =>
                value.body === thread.body &&
                value.author?.login.toLowerCase() ===
                  account.account.toLowerCase(),
            )
            .map((value) => value.id)
        : (await conversationComments())
            .filter(
              (value) =>
                value.body === thread.body &&
                value.user.login.toLowerCase() ===
                  account.account.toLowerCase(),
            )
            .map((value) => value.node_id);
      if (existing.length !== 1)
        throw new Error(
          "Prior reply outcome unknown; never post it again without exact remote evidence",
        );
      thread.reply = {
        threadId: review ? thread.threadId : existing[0]!,
        commentId: replyId.parse(existing[0]),
      };
      thread.state = "replied";
      write();
    }
    if (thread.state === "pending") {
      await check([thread.threadId], []);
      thread.state = "reply-reserved";
      write();
      const posted = z
        .object({
          node_id: replyId,
          body: z.literal(thread.body),
          user: z.object({ login: z.string() }),
        })
        .parse(
          await api(
            review
              ? `${endpoint}/pulls/${options.pullRequest}/comments/${review.root.nodes[0]!.databaseId}/replies`
              : `${endpoint}/issues/${options.pullRequest}/comments`,
            "POST",
            { body: thread.body },
            signal,
            account,
          ),
        );
      if (posted.user.login.toLowerCase() !== account.account.toLowerCase())
        throw new Error("Posted PR reply account mismatch");
      thread.reply = {
        threadId: review ? thread.threadId : posted.node_id,
        commentId: posted.node_id,
      };
      thread.state = "replied";
      write();
    }
    if (thread.disposition !== "defer" && review) {
      await check([thread.threadId], thread.reply ? [thread.reply] : []);
      if (!(await readReviewThread(thread.threadId)).isResolved) {
        thread.state = "resolution-reserved";
        write();
        z.object({
          data: z.object({
            resolveReviewThread: z.object({
              thread: z.object({
                id: z.literal(thread.threadId),
                isResolved: z.literal(true),
              }),
            }),
          }),
        }).parse(
          await api(
            "graphql",
            "POST",
            {
              query:
                "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}",
              variables: { id: thread.threadId },
            },
            signal,
            account,
          ),
        );
      }
    }
    thread.state = "settled";
    write();
  }
  return {
    snapshotToken: feedback.snapshotToken,
    completedThreadIds: effects.threads
      .filter((thread) => thread.disposition !== "defer")
      .map((thread) => thread.threadId),
    deferredThreadIds: effects.threads
      .filter((thread) => thread.disposition === "defer")
      .map((thread) => thread.threadId),
    ownReplies: replies(),
  };
}
