import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  OrchestrationWorkspaceStore,
  defaultWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import {
  capturedNativeThreadIds,
  settleNativePrFeedback,
} from "./OrchestrationPrFeedbackEffects.js";
import type { WorkspaceNativeTickContext } from "./OrchestrationNativeDispatch.js";
import type { GithubWorkflowTransport } from "./OrchestrationGithubWorkflow.js";
import { decodeNativePrObservation } from "./OrchestrationPrWorker.js";

// Independent observations of the consumer-created record, not seeded receipts.
const conversationEffects = z.strictObject({
  bindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
  threads: z
    .array(
      z.strictObject({
        threadId: z.string(),
        disposition: z.literal("answer"),
        body: z.string(),
        state: z.enum(["pending", "reply-reserved", "replied", "settled"]),
        reply: z
          .strictObject({ threadId: z.string(), commentId: z.string() })
          .optional(),
      }),
    )
    .length(1),
});
type ConversationReply = {
  readonly node_id: string;
  readonly body: string;
  readonly user: { readonly login: string };
};
type ConversationHistory =
  | "unique-page-2"
  | "absent"
  | "wrong-actor"
  | "wrong-body"
  | "ambiguous"
  | "later-page-unavailable"
  | "20-full-pages";
type ConversationObservation = {
  expectedState: "pending" | "reply-reserved" | "settled";
  outcome: "rejected" | "settled";
  mutationAttempts: number;
  accepted: ConversationReply[];
  retained: z.infer<typeof conversationEffects>;
  states: string[];
  requests: [string, string][];
  pages: number[];
  expectedPages: number[];
  result?: Awaited<ReturnType<typeof settleNativePrFeedback>>;
};
const assertConversationObservation = (
  observations: ConversationObservation[],
  evaluatedConsumerCases: number,
) => {
  expect(evaluatedConsumerCases).toBeGreaterThan(0);
  expect(observations).toHaveLength(evaluatedConsumerCases);
  for (const observation of observations) {
    const thread = observation.retained.threads[0]!;
    expect(thread.threadId).toBe("IC_original");
    expect(thread.disposition).toBe("answer");
    expect(thread.state).toBe(observation.expectedState);
    expect(observation.pages).toEqual(observation.expectedPages);
    expect(observation.requests).toEqual([
      ["repos/fixture/repo/pulls/91", "GET"],
      ...(observation.expectedState === "pending"
        ? []
        : [["repos/fixture/repo/issues/91/comments", "POST"]]),
      ...observation.expectedPages.map((page) => [
        `repos/fixture/repo/issues/91/comments?per_page=100&page=${page}`,
        "GET",
      ]),
    ]);
    const writes = observation.expectedState === "pending" ? 0 : 1;
    expect(observation.mutationAttempts).toBe(writes);
    expect(observation.accepted).toHaveLength(writes);
    if (writes) expect(thread.body).toBe(observation.accepted[0]!.body);
    if (observation.expectedState === "settled") {
      expect(observation.outcome).toBe("settled");
      const actualReplyId = observation.accepted[0]!.node_id;
      expect(thread.reply).toEqual({
        threadId: actualReplyId,
        commentId: actualReplyId,
      });
      expect(observation.result).toEqual({
        snapshotToken: "conversation-snapshot",
        completedThreadIds: ["IC_original"],
        deferredThreadIds: [],
        ownReplies: [{ threadId: actualReplyId, commentId: actualReplyId }],
      });
      expect(observation.states).toEqual([
        "pending",
        "reply-reserved",
        "replied",
        "settled",
      ]);
    } else {
      expect(observation.outcome).toBe("rejected");
      expect(observation.result).toBeUndefined();
      expect(thread.reply).toBeUndefined();
      expect(observation.states).toEqual(
        writes ? ["pending", "reply-reserved"] : ["pending"],
      );
    }
  }
};

const conversationFixture = (
  history: ConversationHistory = "unique-page-2",
  initialHead = "a".repeat(40),
) => {
  const folder = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "sandcastle-r1c-")),
  );
  const filename = path.join(folder, "workspace.sqlite");
  let store = new OrchestrationWorkspaceStore(filename);
  const configuration = defaultWorkspaceConfiguration("conversation-fixture");
  const context = (): WorkspaceNativeTickContext => ({
    configuration,
    store,
    signal: new AbortController().signal,
    ownerId: randomUUID(),
    passId: randomUUID(),
    operations: {
      perform: async () => ({ state: "blocked", diagnostic: "unused" }),
      evidence: () => [],
      settle: async () => {},
    },
  });
  const account = {
    kind: "github-cli" as const,
    account: "fixture-account",
    allowedAccounts: ["fixture-account"],
  };
  const accepted: ConversationReply[] = [];
  const pages: number[] = [];
  let mutationAttempts = 0;
  const filler = (page: number, count = 100): ConversationReply[] =>
    Array.from({ length: count }, (_, index) => ({
      node_id: `IC_unrelated_${page}_${index}`,
      body: `Unrelated page ${page} comment ${index}`,
      user: { login: "reviewer" },
    }));
  const api = vi.fn<GithubWorkflowTransport>(
    async (endpoint, method, body, signal, authentication) => {
      expect(authentication).toEqual(account);
      expect(signal).toBe(options.context.signal);
      expect(signal.aborted).toBe(false);
      if (endpoint === "repos/fixture/repo/pulls/91" && method === "GET") {
        expect(body).toBeUndefined();
        return {
          state: "open",
          merged: false,
          draft: true,
          head: { sha: initialHead },
        };
      }
      if (
        endpoint === "repos/fixture/repo/issues/91/comments" &&
        method === "POST"
      ) {
        mutationAttempts++;
        const payload = z.strictObject({ body: z.string() }).parse(body);
        accepted.push(
          Object.freeze({
            node_id: "IC_reply",
            body: payload.body,
            user: Object.freeze({ login: account.account }),
          }),
        );
        throw new Error("R1c accepted POST response lost");
      }
      const pageMatch =
        /^repos\/fixture\/repo\/issues\/91\/comments\?per_page=100&page=([1-9][0-9]*)$/.exec(
          endpoint,
        );
      if (pageMatch && method === "GET") {
        expect(body).toBeUndefined();
        const page = Number(pageMatch[1]);
        pages.push(page);
        expect(page).toBeLessThanOrEqual(20);
        expect(accepted).toHaveLength(1);
        const reply = {
          ...accepted[0]!,
          user: { login: "FIXTURE-ACCOUNT" },
        };
        switch (history) {
          case "unique-page-2":
            expect(page).toBeLessThanOrEqual(2);
            return page === 1 ? filler(page) : [reply];
          case "absent":
            return [];
          case "wrong-actor":
            return [{ ...reply, user: { login: "different-actor" } }];
          case "wrong-body":
            return [
              {
                ...reply,
                body: reply.body
                  .replace("a".repeat(40), "b".repeat(40))
                  .replace("sandcastle-pr-feedback:", "altered-marker:"),
              },
            ];
          case "ambiguous":
            expect(page).toBeLessThanOrEqual(2);
            return page === 1
              ? [reply, ...filler(page, 99)]
              : [{ ...reply, node_id: "IC_duplicate" }];
          case "later-page-unavailable":
            if (page === 2) throw new Error("R1c later page unavailable");
            expect(page).toBe(1);
            return [reply, ...filler(page, 99)];
          case "20-full-pages":
            return page === 1 ? [reply, ...filler(page, 99)] : filler(page);
        }
      }
      throw new Error(`Unexpected R1c transport: ${method} ${endpoint}`);
    },
  );
  const check = vi.fn(async () => ({ conflictingThreadIds: [] as string[] }));
  const options = {
    context: context(),
    proposalId: "conversation-proposal",
    operationId: randomUUID(),
    repository: "fixture/repo",
    pullRequest: 91,
    revision: "a".repeat(40),
    account,
    handoff: {
      feedback: {
        snapshotToken: "conversation-snapshot",
        newComments: [{ threadId: "IC_original", commentId: "IC_original" }],
      },
    },
    nativePlan: {
      kind: "completed",
      artifact: JSON.stringify({
        repairPlan: "Answer captured conversation feedback",
        threads: [
          {
            threadId: "IC_original",
            disposition: "answer",
            response: "The captured question is answered on this candidate.",
          },
        ],
      }),
    },
    api,
    check,
  };
  const record = () => {
    const records = store.inspectRecords("native-pr-feedback-effects/", 2);
    expect(records).toHaveLength(1);
    const key = records[0]!.key;
    return { key, value: conversationEffects.parse(store.read(key).value) };
  };
  expect(store.inspectRecords("native-pr-feedback-effects/", 2)).toEqual([]);
  return {
    options,
    api,
    check,
    record,
    reopen: () => {
      const before = record();
      const previousContext = options.context;
      store.close();
      store = new OrchestrationWorkspaceStore(filename);
      options.context = context();
      expect(options.context).not.toBe(previousContext);
      expect(options.context.ownerId).not.toBe(previousContext.ownerId);
      expect(record()).toEqual(before);
    },
    observe: (
      expectedState: ConversationObservation["expectedState"],
      expectedPages: number[],
      result?: ConversationObservation["result"],
    ): ConversationObservation => {
      const retained = record();
      const states = store
        .inspectRecordHistory(retained.key)
        .reverse()
        .map(
          (event) => conversationEffects.parse(event.value).threads[0]!.state,
        )
        .filter((state, index, all) => index === 0 || state !== all[index - 1]);
      return {
        expectedState,
        outcome: result === undefined ? "rejected" : "settled",
        mutationAttempts,
        accepted: [...accepted],
        retained: retained.value,
        states,
        requests: api.mock.calls.map(([endpoint, method]) => [
          endpoint,
          method,
        ]),
        pages: [...pages],
        expectedPages,
        result,
      };
    },
    close: () => {
      store.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
};

const loseConversationResponseAndReopen = async (
  f: ReturnType<typeof conversationFixture>,
) => {
  await expect(settleNativePrFeedback(f.options)).rejects.toThrow(
    "R1c accepted POST response lost",
  );
  assertConversationObservation([f.observe("reply-reserved", [])], 1);
  expect(f.record().value.threads[0]!.body).toContain(
    `Reviewed on candidate \`${f.options.revision}\`.`,
  );
  expect(f.record().value.threads[0]!.body).toMatch(
    /<!-- sandcastle-pr-feedback:[a-f0-9]{64} -->/,
  );
  expect(f.check).toHaveBeenCalledExactlyOnceWith(
    "https://github.com/fixture/repo/pull/91",
    "fixture-account",
    "conversation-snapshot",
    f.options.context.signal,
    ["IC_original"],
    [],
  );
  expect(
    f.api.mock.calls.map(([endpoint, method]) => [endpoint, method]),
  ).toEqual([
    ["repos/fixture/repo/pulls/91", "GET"],
    ["repos/fixture/repo/issues/91/comments", "POST"],
  ]);
  f.reopen();
  assertConversationObservation([f.observe("reply-reserved", [])], 1);
};

describe.sequential("R1c conversation reply", () => {
  const observations: ConversationObservation[] = [];
  it.each([
    ["unique-page-2", [1, 2], undefined],
    ["absent", [1], "Prior reply outcome unknown"],
    ["wrong-actor", [1], "Prior reply outcome unknown"],
    ["wrong-body", [1], "Prior reply outcome unknown"],
    ["ambiguous", [1, 2], "Prior reply outcome unknown"],
    ["later-page-unavailable", [1, 2], "R1c later page unavailable"],
    [
      "20-full-pages",
      Array.from({ length: 20 }, (_, index) => index + 1),
      "exceeds supported complete pagination",
    ],
  ] satisfies [ConversationHistory, number[], string | undefined][])(
    "R1c conversation reply history: %s",
    async (history, expectedPages, error) => {
      const f = conversationFixture(history);
      try {
        await loseConversationResponseAndReopen(f);
        if (error === undefined) {
          const result = await settleNativePrFeedback(f.options);
          const observation = f.observe("settled", expectedPages, result);
          assertConversationObservation([observation], 1);
          const calls = f.api.mock.calls.length;
          const checks = f.check.mock.calls.length;
          // Also persist the settled receipt across a real reopen.
          f.reopen();
          expect(await settleNativePrFeedback(f.options)).toEqual(result);
          expect(f.api).toHaveBeenCalledTimes(calls);
          expect(f.check).toHaveBeenCalledTimes(checks);
          observations.push(f.observe("settled", expectedPages, result));
        } else {
          await expect(settleNativePrFeedback(f.options)).rejects.toThrow(
            error,
          );
          assertConversationObservation(
            [f.observe("reply-reserved", expectedPages)],
            1,
          );
          f.reopen();
          await expect(settleNativePrFeedback(f.options)).rejects.toThrow(
            error,
          );
          const observation = f.observe("reply-reserved", [
            ...expectedPages,
            ...expectedPages,
          ]);
          assertConversationObservation([observation], 1);
          observations.push(observation);
        }
        expect(f.check).toHaveBeenCalledTimes(1);
      } finally {
        f.close();
      }
    },
  );
  it.each(["revision", "account", "handoff"] as const)(
    "R1c conversation reply same-key binding drift: %s",
    async (field) => {
      const f = conversationFixture();
      try {
        await loseConversationResponseAndReopen(f);
        const before = f.record();
        const calls = f.api.mock.calls.length;
        const changed = { ...f.options };
        if (field === "revision") changed.revision = "b".repeat(40);
        if (field === "account")
          changed.account = {
            ...f.options.account,
            account: "other-account",
          };
        if (field === "handoff") {
          changed.handoff = {
            feedback: {
              ...f.options.handoff.feedback,
              newComments: [
                { threadId: "IC_changed", commentId: "IC_changed" },
              ],
            },
          };
          changed.nativePlan = {
            ...f.options.nativePlan,
            artifact: f.options.nativePlan.artifact.replace(
              "IC_original",
              "IC_changed",
            ),
          };
        }
        await expect(settleNativePrFeedback(changed)).rejects.toThrow(
          "Retained feedback effect binding changed",
        );
        expect(f.api).toHaveBeenCalledTimes(calls);
        expect(f.check).toHaveBeenCalledTimes(1);
        expect(f.record()).toEqual(before);
        const observation = f.observe("reply-reserved", []);
        assertConversationObservation([observation], 1);
        observations.push(observation);
      } finally {
        f.close();
      }
    },
  );
  it("R1c conversation reply initial head guard blocks before POST", async () => {
    const f = conversationFixture("unique-page-2", "b".repeat(40));
    try {
      await expect(settleNativePrFeedback(f.options)).rejects.toMatchObject({
        issues: [
          {
            code: "invalid_value",
            values: ["a".repeat(40)],
            path: ["head", "sha"],
          },
        ],
      });
      expect(f.check).toHaveBeenCalledTimes(1);
      expect(
        f.api.mock.calls.map(([endpoint, method]) => [endpoint, method]),
      ).toEqual([["repos/fixture/repo/pulls/91", "GET"]]);
      const observation = f.observe("pending", []);
      assertConversationObservation([observation], 1);
      observations.push(observation);
    } finally {
      f.close();
    }
  });
  it("R1c conversation reply oracle rejects five altered observations", () => {
    // Sequential cases above supply actual consumer observations, not canned output.
    expect(observations).toHaveLength(11);
    assertConversationObservation(observations, 11);
    const success = observations.find(
      (row) => row.expectedState === "settled",
    )!;
    const reserved = observations.find(
      (row) => row.expectedState === "reply-reserved",
    )!;
    const controls = [
      { ...success, mutationAttempts: 2 },
      {
        ...success,
        result: {
          ...success.result!,
          ownReplies: [{ threadId: "IC_wrong", commentId: "IC_wrong" }],
        },
      },
      { ...reserved, outcome: "settled" as const },
      { ...success, pages: [1] },
    ];
    let rejectedControls = 0;
    for (const control of controls) {
      expect(() => assertConversationObservation([control], 1)).toThrow();
      rejectedControls++;
    }
    expect(() => assertConversationObservation([], 0)).toThrow();
    rejectedControls++;
    expect(rejectedControls).toBe(5);
  });
});

describe("worker-owned native PR feedback effects (injected provider)", () => {
  const fixture = () => {
    const store = new OrchestrationWorkspaceStore(":memory:");
    const context: WorkspaceNativeTickContext = {
      configuration: defaultWorkspaceConfiguration("fixture"),
      store,
      signal: new AbortController().signal,
      ownerId: randomUUID(),
      passId: randomUUID(),
      operations: {
        perform: async () => ({ state: "blocked", diagnostic: "unused" }),
        evidence: () => [],
        settle: async () => {},
      },
    };
    const source = {
      id: "PRRC_root",
      databaseId: 7,
      body: "Actual scoped finding",
      author: { login: "reviewer" },
    };
    const comments = [source];
    let resolved = false;
    let loseReply = false;
    let loseResolution = false;
    const api = vi.fn<GithubWorkflowTransport>(
      async (endpoint, method, body) => {
        const payload =
          body === undefined
            ? {}
            : z.record(z.string(), z.unknown()).parse(body);
        if (endpoint === "repos/fixture/repo/pulls/91" && method === "GET")
          return {
            state: "open",
            merged: false,
            draft: true,
            head: { sha: "a".repeat(40) },
          };
        if (endpoint === "graphql" && typeof payload.query === "string") {
          if (payload.query.startsWith("query"))
            return {
              data: {
                node: {
                  id: "PRRT_original",
                  isResolved: resolved,
                  pullRequest: {
                    number: 91,
                    repository: { nameWithOwner: "fixture/repo" },
                  },
                  root: { nodes: [{ databaseId: 7 }] },
                  comments: { nodes: comments },
                },
              },
            };
          resolved = true;
          if (loseResolution) {
            loseResolution = false;
            throw new Error(
              "Fixture resolution response lost after remote effect",
            );
          }
          return {
            data: {
              resolveReviewThread: {
                thread: { id: "PRRT_original", isResolved: true },
              },
            },
          };
        }
        if (
          endpoint === "repos/fixture/repo/pulls/91/comments/7/replies" &&
          method === "POST"
        ) {
          const reply = {
            id: "PRRC_reply",
            databaseId: 8,
            body: String(payload.body),
            author: { login: "fixture-account" },
          };
          comments.push(reply);
          if (loseReply) {
            loseReply = false;
            throw new Error("Fixture reply response lost after remote effect");
          }
          return {
            node_id: reply.id,
            body: reply.body,
            user: { login: reply.author.login },
          };
        }
        throw new Error(`Unexpected fixture transport: ${method} ${endpoint}`);
      },
    );
    const unchanged: { conflictingThreadIds: string[] } = {
      conflictingThreadIds: [],
    };
    const check = vi.fn(async () => unchanged);
    const options = {
      context,
      proposalId: "p",
      operationId: randomUUID(),
      repository: "fixture/repo",
      pullRequest: 91,
      revision: "a".repeat(40),
      account: {
        kind: "github-cli" as const,
        account: "fixture-account",
        allowedAccounts: ["fixture-account"],
      },
      handoff: {
        feedback: {
          snapshotToken: "opaque-token",
          newComments: [{ threadId: "PRRT_original", commentId: source.id }],
        },
      },
      nativePlan: {
        kind: "completed",
        artifact: JSON.stringify({
          repairPlan: "Scoped correction",
          threads: [
            {
              threadId: "PRRT_original",
              disposition: "fix",
              response:
                "The scoped condition is corrected and its host checks pass.",
            },
          ],
        }),
      },
      api,
      check,
    };
    return {
      store,
      options,
      api,
      comments,
      check,
      setLoseReply: () => {
        loseReply = true;
      },
      setLoseResolution: () => {
        loseResolution = true;
      },
      resolved: () => resolved,
    };
  };
  it.each(["normal", "lost-reply", "lost-resolution"] as const)(
    "posts once, resolves with thread-qualified freshness checks and recovers exact remote effects: %s",
    async (mode) => {
      const f = fixture();
      try {
        if (mode === "lost-reply") f.setLoseReply();
        if (mode === "lost-resolution") f.setLoseResolution();
        if (mode !== "normal")
          await expect(settleNativePrFeedback(f.options)).rejects.toThrow(
            "response lost",
          );
        const acknowledgment = await settleNativePrFeedback(f.options);
        expect(acknowledgment).toEqual({
          snapshotToken: "opaque-token",
          completedThreadIds: ["PRRT_original"],
          deferredThreadIds: [],
          ownReplies: [{ threadId: "PRRT_original", commentId: "PRRC_reply" }],
        });
        expect(f.comments).toHaveLength(2);
        expect(f.resolved()).toBe(true);
        expect(f.comments[1]!.body).toContain("🤖 AI-authored reply");
        expect(f.check).toHaveBeenLastCalledWith(
          "https://github.com/fixture/repo/pull/91",
          "fixture-account",
          "opaque-token",
          expect.any(AbortSignal),
          ["PRRT_original"],
          [{ threadId: "PRRT_original", commentId: "PRRC_reply" }],
        );
        const effects = f.api.mock.calls.length;
        expect(await settleNativePrFeedback(f.options)).toEqual(acknowledgment);
        expect(f.api.mock.calls).toHaveLength(effects);
      } finally {
        f.store.close();
      }
    },
  );
  it("leaves concurrently changed feedback unresolved and unacknowledged, never claiming the reply completed it", async () => {
    const f = fixture();
    try {
      f.check.mockResolvedValueOnce({ conflictingThreadIds: [] });
      f.check.mockResolvedValue({ conflictingThreadIds: ["PRRT_original"] });
      await expect(settleNativePrFeedback(f.options)).rejects.toThrow(
        "feedback changed",
      );
      expect(f.comments).toHaveLength(2);
      expect(f.resolved()).toBe(false);
    } finally {
      f.store.close();
    }
  });
  it("requires a complete original captured-thread plan and preserves opaque native results", async () => {
    const f = fixture();
    try {
      await expect(
        settleNativePrFeedback({
          ...f.options,
          nativePlan: {
            kind: "completed",
            artifact: JSON.stringify({
              repairPlan: "Incorrectly omitted thread",
              threads: [],
            }),
          },
        }),
      ).rejects.toThrow("Complete exact");
      expect(f.api).not.toHaveBeenCalled();
      expect(capturedNativeThreadIds(f.options.handoff)).toEqual([
        "PRRT_original",
      ]);
      const complete = decodeNativePrObservation(
        JSON.stringify({
          schemaVersion: 1,
          outcome: "handed_off",
          text: "Thread ID: `PRRT_original`\nThread ID: `PRRT_unchanged`",
          feedback: {
            snapshotToken: "opaque-token",
            changedThreadIds: ["PRRT_original"],
          },
        }),
      );
      expect(capturedNativeThreadIds(complete)).toEqual([
        "PRRT_original",
        "PRRT_unchanged",
      ]);
      const native = decodeNativePrObservation(
        'Readable native handoff\n{"schemaVersion":1,"outcome":"handed_off","feedback":{"snapshotToken":"opaque-token"}}',
      );
      expect(native.feedback.snapshotToken).toBe("opaque-token");
      expect(() =>
        decodeNativePrObservation("interrupted partial JSON {"),
      ).toThrow("no complete structured result");
    } finally {
      f.store.close();
    }
  });
});
