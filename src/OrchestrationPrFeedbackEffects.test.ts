import { randomUUID } from "node:crypto";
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
