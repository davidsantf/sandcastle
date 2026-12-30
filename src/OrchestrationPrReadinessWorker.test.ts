import { describe, expect, it, vi } from "vitest";
import type { OrchestrationProject } from "./MultiProjectProtocol.js";
import type { GithubWorkflowTransport } from "./OrchestrationGithubWorkflow.js";
import { reviewerModelFamilyReadinessEvidence } from "./OrchestrationPrReadiness.js";
import {
  adoReadinessTransport,
  runNativeAdoPrReadinessStep,
  prReadinessEvidenceKey,
  prReadinessKey,
  prReadinessRetainedSchema,
  produceFailBeforeFixReadinessEvidence,
  readHostReadinessCommentIds,
  runNativePrReadinessStep,
  settleHostReadinessCommentIds,
  writePrReadinessEvidence,
} from "./OrchestrationPrReadinessWorker.js";
import { prRiskKey } from "./OrchestrationPrRiskLane.js";

const head = "a".repeat(40);
const pushed = "c".repeat(40);
const account = {
  kind: "github-cli" as const,
  account: "sandcastle-bot",
  allowedAccounts: ["sandcastle-bot"],
};
const author = { login: "author", id: 1, type: "User" };
const human = { login: "maintainer", id: 2, type: "User" };
const bot = { login: "copilot[bot]", id: 4, type: "Bot" };
const project: OrchestrationProject = {
  id: "api",
  repositoryRoot: process.cwd(),
  mode: "individual",
  hub: { kind: "github", repository: "org/repo", pullRequest: 7 },
};
const validation = (revision: string) => ({
  revision,
  configurationRevision: 1,
  commandsDigest: "d".repeat(64),
  state: "passed",
  evaluatedScope: 2,
  checks: [{ name: "unit", state: "passed", evaluatedScope: 2 }],
});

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

const fixture = () => {
  const world = {
    head,
    baseRef: "main",
    finalBaseRef: undefined as string | undefined,
    state: "open",
    reviews: [
      { id: 10, state: "APPROVED", commit_id: head, user: human },
    ] as unknown[],
    comments: [] as {
      id: number;
      node_id?: string;
      body: string;
      user: { login: string };
    }[],
    failWrite: false,
    rateLimited: false,
  };
  const calls: { endpoint: string; method: string }[] = [];
  const api = vi.fn<GithubWorkflowTransport>(
    async (endpoint, method, body, _signal, authentication) => {
      calls.push({ endpoint, method });
      expect(authentication).toBe(account);
      if (method === "POST" || method === "PATCH") {
        if (world.rateLimited) {
          world.rateLimited = false;
          throw new Error(
            "GitHub workflow POST failed (403); outcome may be unknown",
          );
        }
        const text = (body as { body: string }).body;
        let row: (typeof world.comments)[number];
        if (method === "POST") {
          row = {
            id: 100 + world.comments.length,
            node_id: `IC_node${100 + world.comments.length}`,
            body: text,
            user: { login: account.account },
          };
          world.comments.push(row);
        } else {
          row = world.comments.find((c) =>
            endpoint.endsWith(`/comments/${c.id}`),
          )!;
          if (!row)
            throw new Error(
              "GitHub workflow PATCH failed (404); outcome may be unknown",
            );
          row.body = text;
        }
        if (world.failWrite) throw new Error("lost response");
        return row;
      }
      expect(method).toBe("GET");
      if (endpoint === "repos/org/repo/pulls/7")
        return {
          state: world.state,
          merged: false,
          head: {
            sha: world.head,
            ref: "work/one",
            repo: { full_name: "org/repo" },
          },
          base: {
            ref:
              calls.filter((call) => call.endpoint === endpoint).length === 4
                ? (world.finalBaseRef ?? world.baseRef)
                : world.baseRef,
          },
          user: author,
        };
      if (endpoint.includes("/protection"))
        return { required_status_checks: { contexts: [], checks: [] } };
      if (endpoint.includes("/rules/")) return [];
      if (endpoint.includes("/check-runs"))
        return { total_count: 0, check_runs: [] };
      if (endpoint.includes("/status?")) return { statuses: [] };
      if (endpoint.endsWith("/issues/7")) return { labels: [] };
      if (endpoint.includes("/reviews?")) return world.reviews;
      if (endpoint.includes("/issues/7/comments?")) return world.comments;
      const single = /issues\/comments\/(\d+)$/.exec(endpoint);
      if (single) {
        const row = world.comments.find((c) => c.id === Number(single[1]));
        if (!row) throw new Error("GitHub workflow GET failed (404)");
        return row;
      }
      if (endpoint.includes("/collaborators/maintainer/permission"))
        return { role_name: "maintain", user: human };
      throw new Error(`unexpected ${method} ${endpoint}`);
    },
  );
  const store = memoryStore();
  const validate = vi.fn(async (revision: string) => validation(revision));
  const step = (
    extra: Pick<
      Partial<Parameters<typeof runNativePrReadinessStep>[0]>,
      "comment" | "headRevision" | "reviewerModelBinding" | "riskTargetRevision"
    > = {},
  ) =>
    runNativePrReadinessStep({
      store,
      namespace: "ws",
      proposalId: "p1",
      project,
      api,
      account,
      headRevision: extra.headRevision ?? world.head,
      reviewerModelBinding: extra.reviewerModelBinding,
      ...(extra.riskTargetRevision
        ? { riskTargetRevision: extra.riskTargetRevision }
        : {}),
      validate,
      comment: extra.comment ?? true,
      signal: new AbortController().signal,
    });
  const retained = () =>
    prReadinessRetainedSchema.parse(
      store.read(prReadinessKey("ws", "p1", 7)).value,
    );
  return { world, calls, api, store, validate, step, retained };
};

describe("native PR readiness step", () => {
  it("shows a retained exact-head risk tier as information without changing state", async () => {
    const f = fixture();
    const base = "b".repeat(40);
    f.store.compareAndSwap(prRiskKey("ws", "p1", 7, head, base), 0, {
      schemaVersion: 1,
      pullRequest: 7,
      tier: "high",
      reason: "Sensitive path changed",
      headRevision: head,
      targetRevision: base,
      mergeBase: base,
      changedFileCount: 1,
    });
    const result = await f.step({ riskTargetRevision: base });
    expect(result).toMatchObject({
      readiness: {
        state: "ready",
        agentEvidence: [],
        risk: { tier: "high", headRevision: head, targetRevision: base },
      },
      comment: "posted",
    });
    expect(f.world.comments[0]!.body).toContain(
      "Risk tier: high (Sensitive path changed",
    );
    expect(f.world.comments[0]!.body).toContain("never approval");

    // Another base, or a head the lane has not classified, shows no tier.
    const other = fixture();
    const unbound = await other.step({ riskTargetRevision: "e".repeat(40) });
    expect(unbound.readiness.risk).toBeUndefined();
    expect(unbound.readiness.state).toBe(result.readiness.state);
    f.world.head = pushed;
    const moved = await f.step({ riskTargetRevision: base });
    expect(moved.readiness.risk).toBeUndefined();
    expect(f.world.comments[0]!.body).not.toContain("Risk tier");
  });

  it("never republishes a secret-shaped reason in the readiness comment", async () => {
    const f = fixture();
    const base = "b".repeat(40);
    const secret = `github_pat_${"B".repeat(22)}_${"C".repeat(59)}`;
    f.store.compareAndSwap(prRiskKey("ws", "p1", 7, head, base), 0, {
      schemaVersion: 1,
      pullRequest: 7,
      tier: "high",
      reason: `Validation log printed GH_TOKEN=${secret}`,
      headRevision: head,
      targetRevision: base,
      mergeBase: base,
      changedFileCount: 1,
    });
    await expect(f.step({ riskTargetRevision: base })).rejects.toThrow(
      "Readiness comment exceeds safe publication boundaries",
    );
    expect(f.world.comments).toHaveLength(0);
    expect(f.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("reaches ready on an authorized human approval and posts one evidence comment", async () => {
    const f = fixture();
    const result = await f.step();
    expect(result).toMatchObject({
      readiness: { state: "ready", headRevision: head, mergeAuthorized: false },
      comment: "posted",
    });
    expect(f.validate).toHaveBeenCalledWith(head);
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.comments[0]!.body).toContain("Readiness: ready at");
    expect(f.world.comments[0]!.body).toContain(
      "Human approval is the only merge gate",
    );
    expect(await f.step()).toMatchObject({ comment: "current" });
    expect(f.calls.filter((c) => c.method !== "GET")).toEqual([
      { endpoint: "repos/org/repo/issues/7/comments", method: "POST" },
    ]);
  });

  it("never writes when the comment is disabled and only uses allowed endpoints", async () => {
    const f = fixture();
    expect(await f.step({ comment: false })).toMatchObject({
      readiness: { state: "ready" },
      comment: "disabled",
    });
    for (const call of f.calls) {
      expect(call.method).toBe("GET");
      expect(call.endpoint).not.toMatch(/merge|reviews$|labels|events|state/);
    }
  });

  it("edits the same comment in place when a new head supersedes the old one", async () => {
    const f = fixture();
    await f.step();
    f.world.head = pushed;
    const result = await f.step();
    // The human approval was on the old head, so the new head is not ready.
    expect(result).toMatchObject({
      readiness: { state: "pending", headRevision: pushed },
      comment: "updated",
    });
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.comments[0]!.body).toContain(
      `Supersedes readiness for previous head \`${head}\``,
    );
    expect(f.retained()).toMatchObject({
      headRevision: pushed,
      previousHead: head,
      comment: { state: "posted", id: 100 },
    });
  });

  it.each([
    [
      "bot-only approval",
      (w: ReturnType<typeof fixture>["world"]) => {
        w.reviews = [{ id: 10, state: "APPROVED", commit_id: head, user: bot }];
      },
    ],
    [
      "dismissed approval",
      (w: ReturnType<typeof fixture>["world"]) => {
        w.reviews.push({
          id: 11,
          state: "DISMISSED",
          commit_id: head,
          user: human,
        });
      },
    ],
    [
      "closed PR",
      (w: ReturnType<typeof fixture>["world"]) => {
        w.state = "closed";
      },
    ],
  ])("is not ready for a %s", async (_, change) => {
    const f = fixture();
    change(f.world);
    expect((await f.step()).readiness.state).not.toBe("ready");
  });

  it("treats a stale host head or failed validation run as not ready", async () => {
    const f = fixture();
    expect((await f.step({ headRevision: pushed })).readiness.state).toBe(
      "stale",
    );
    f.validate.mockRejectedValueOnce(new Error("checkout unavailable"));
    const failed = await f.step();
    expect(failed.readiness).toMatchObject({
      state: "unknown",
      localValidation: { state: "unknown" },
    });
  });

  it("records the comment's node ID durably for the host-owned ignore list (#120)", async () => {
    const ids = (f: ReturnType<typeof fixture>) =>
      readHostReadinessCommentIds(f.store, "ws", "p1", 7);
    const f = fixture();
    await f.step();
    expect(f.retained().comment).toMatchObject({
      state: "posted",
      id: 100,
      nodeId: "IC_node100",
    });
    expect(ids(f)).toEqual(["IC_node100"]);
    // An in-place edit keeps the same identity, including while reserved.
    f.world.failWrite = true;
    f.world.head = pushed;
    expect(await f.step()).toMatchObject({ comment: "retry" });
    expect(f.retained().comment).toMatchObject({
      state: "reserved",
      operation: "update",
      nodeId: "IC_node100",
    });
    expect(ids(f)).toEqual(["IC_node100"]);
    // An edit whose response evidence mismatches stops writes, but the
    // verified sticky stays host-owned so its edit is never admitted.
    f.world.failWrite = false;
    f.world.comments[0]!.user = { login: "someone-else" };
    expect(await f.step()).toMatchObject({ comment: "unknown" });
    expect(f.retained().comment).toMatchObject({
      state: "unknown",
      nodeId: "IC_node100",
    });
    expect(ids(f)).toEqual(["IC_node100"]);
    // A comment deleted on GitHub is no longer host-owned.
    const d = fixture();
    await d.step();
    d.world.comments = [];
    d.world.head = pushed;
    expect(await d.step()).toMatchObject({ comment: "unknown" });
    expect(ids(d)).toEqual([]);

    // A lost create receipt is settled by marker, then its node ID is known.
    const g = fixture();
    g.world.failWrite = true;
    await g.step();
    expect(ids(g)).toEqual([]);
    g.world.failWrite = false;
    expect(
      await settleHostReadinessCommentIds({
        store: g.store,
        namespace: "ws",
        proposalId: "p1",
        repository: "org/repo",
        pullRequest: 7,
        api: g.api,
        account,
        signal: new AbortController().signal,
      }),
    ).toEqual(["IC_node100"]);
    expect(g.calls.filter((c) => c.method !== "GET")).toHaveLength(1);

    // A legacy record is backfilled only from its own verified comment.
    const legacyFixture = async () => {
      const h = fixture();
      await h.step();
      const legacy = h.retained();
      const { nodeId: _dropped, ...withoutNode } = legacy.comment as {
        nodeId?: string;
      };
      const key = prReadinessKey("ws", "p1", 7);
      h.store.compareAndSwap(key, h.store.read(key).version, {
        ...legacy,
        comment: withoutNode,
      });
      expect(ids(h)).toEqual([]);
      return h;
    };
    const settle = (
      h: ReturnType<typeof fixture>,
      api: GithubWorkflowTransport = h.api,
    ) =>
      settleHostReadinessCommentIds({
        store: h.store,
        namespace: "ws",
        proposalId: "p1",
        repository: "org/repo",
        pullRequest: 7,
        api,
        account,
        signal: new AbortController().signal,
      });
    const h = await legacyFixture();
    // A transient read failure leaves it unsettled, so a handoff is held.
    await expect(
      settle(h, async () => {
        throw new Error("network down");
      }),
    ).rejects.toThrow("not yet settled");
    expect(h.retained().comment).toMatchObject({ state: "posted", id: 100 });
    expect(await settle(h)).toEqual(["IC_node100"]);
    expect(h.calls.filter((c) => c.method !== "GET")).toHaveLength(1);
    // The readiness step backfills it too, never from another author.
    const i = await legacyFixture();
    i.world.comments[0]!.user = { login: "someone-else" };
    expect(await i.step()).toMatchObject({ comment: "unknown" });
    expect(await settle(i)).toEqual([]);
    const j = await legacyFixture();
    expect(await j.step()).toMatchObject({ comment: "current" });
    expect(ids(j)).toEqual(["IC_node100"]);
    // A deleted comment is final and cannot hold a handoff.
    const k = await legacyFixture();
    k.world.comments = [];
    expect(await settle(k)).toEqual([]);
    expect(k.retained().comment).toMatchObject({ state: "unknown" });
  });

  it("resolves an uncertain create only by exactly one marked comment, never reposting", async () => {
    const f = fixture();
    f.world.failWrite = true;
    expect(await f.step()).toMatchObject({
      readiness: { state: "ready" },
      comment: "retry",
    });
    expect(f.retained().comment).toMatchObject({
      state: "reserved",
      operation: "create",
    });
    f.world.failWrite = false;
    expect(await f.step()).toMatchObject({ comment: "current" });
    expect(f.world.comments).toHaveLength(1);

    const g = fixture();
    g.world.failWrite = true;
    expect(await g.step()).toMatchObject({ comment: "retry" });
    g.world.failWrite = false;
    g.world.comments = [];
    expect(await g.step()).toMatchObject({ comment: "unknown" });
    expect(await g.step()).toMatchObject({ comment: "unknown" });
    expect(g.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(g.world.comments).toHaveLength(0);
  });

  it("retries a create that GitHub rejected with a rate-limit 403", async () => {
    const f = fixture();
    f.world.rateLimited = true;
    expect(await f.step()).toMatchObject({
      readiness: { state: "ready" },
      comment: "retry",
    });
    expect(f.retained().comment).toBeUndefined();
    expect(await f.step()).toMatchObject({ comment: "posted" });
    expect(f.world.comments).toHaveLength(1);
  });

  it("stops writing, without failing the pass, when the comment was deleted", async () => {
    const f = fixture();
    await f.step();
    f.world.comments = [];
    f.world.head = pushed;
    expect(await f.step()).toMatchObject({
      readiness: { headRevision: pushed },
      comment: "unknown",
    });
    expect(f.retained().comment).toMatchObject({ state: "unknown" });
    f.world.reviews = [];
    expect(await f.step()).toMatchObject({ comment: "unknown" });
    expect(f.calls.filter((c) => c.method !== "GET")).toHaveLength(2);
    expect(f.world.comments).toHaveLength(0);
  });

  it("attaches only current-head agent evidence, which never satisfies the human gate", async () => {
    const f = fixture();
    f.world.reviews = [];
    writePrReadinessEvidence(
      f.store,
      "ws",
      "p1",
      reviewerModelFamilyReadinessEvidence({
        revision: head,
        relationship: "different-family",
        evidenceDigest: "e".repeat(64),
      }),
    );
    writePrReadinessEvidence(
      f.store,
      "ws",
      "p1",
      reviewerModelFamilyReadinessEvidence({
        revision: pushed,
        relationship: "same-family",
        evidenceDigest: "f".repeat(64),
      }),
    );
    const result = await f.step();
    expect(result.readiness.state).toBe("pending");
    expect(result.readiness.agentEvidence).toEqual([
      expect.objectContaining({ revision: head, outcome: "different-family" }),
    ]);
    expect(f.world.comments[0]!.body).toContain(
      "Reviewer/implementer model family: different-family (evidence, not approval)",
    );
    expect(() =>
      writePrReadinessEvidence(
        f.store,
        "ws",
        "p1",
        reviewerModelFamilyReadinessEvidence({
          revision: head,
          relationship: "same-family",
          evidenceDigest: "e".repeat(64),
        }),
      ),
    ).toThrow("Different readiness evidence");
  });

  it.each([true, false])(
    "shows unconfirmed telemetry without retaining it or changing readiness (human approval: %s)",
    async (hasApproval) => {
      const f = fixture();
      if (!hasApproval) f.world.reviews = [];
      const baseline = await f.step({ comment: false });
      const unknown = {
        reviewerModelBinding: {
          headRef: "work/one",
          baseRef: "main",
          headRepository: "org/repo",
          showUnknown: true,
        },
      };
      const initial = await f.step(unknown);
      // Workspace pass history stores the returned result verbatim.
      expect(initial.readiness).toEqual(baseline.readiness);
      expect(f.retained().record).toEqual(baseline.readiness);
      const slot = prReadinessEvidenceKey(
        "ws",
        "p1",
        head,
        "reviewer-model-family",
      );
      expect(f.store.read(slot).version).toBe(0);
      expect(f.world.comments[0]!.body).toContain(
        "Reviewer/implementer model family: unknown (evidence, not approval)",
      );
      expect((await f.step(unknown)).comment).toBe("current");

      const known = reviewerModelFamilyReadinessEvidence({
        revision: head,
        relationship: "same-family",
        evidenceDigest: "f".repeat(64),
      });
      for (let i = 0; i < 2; i++)
        writePrReadinessEvidence(f.store, "ws", "p1", known);
      expect(f.store.read(slot).version).toBe(1);
      const confirmed = await f.step(unknown);
      expect(confirmed.readiness).toEqual({
        ...baseline.readiness,
        agentEvidence: [known],
      });
      expect(confirmed.comment).toBe("updated");

      f.world.head = pushed;
      const changed = await f.step({ ...unknown, headRevision: head });
      expect(changed.readiness).toMatchObject({
        state: "stale",
        headRevision: pushed,
        agentEvidence: [],
      });
      expect(f.world.comments).toHaveLength(1);
      expect(f.world.comments[0]!.body).not.toContain(
        "Reviewer/implementer model family:",
      );
    },
  );

  it("ignores a malformed optional model slot without changing readiness", async () => {
    const f = fixture();
    const slot = prReadinessEvidenceKey(
      "ws",
      "p1",
      head,
      "reviewer-model-family",
    );
    f.store.compareAndSwap(slot, 0, { invalid: true });
    expect(await f.step({ comment: false })).toMatchObject({
      readiness: { state: "ready", agentEvidence: [] },
    });
    expect(f.store.read(slot).value).toEqual({ invalid: true });
  });

  it("removes cached evidence after a same-SHA retarget without changing readiness", async () => {
    const f = fixture();
    const reviewerModelBinding = {
      headRef: "work/one",
      baseRef: "main",
      headRepository: "org/repo",
    };
    const evidence = reviewerModelFamilyReadinessEvidence({
      revision: head,
      relationship: "different-family",
      evidenceDigest: "f".repeat(64),
    });
    writePrReadinessEvidence(f.store, "ws", "p1", evidence);
    expect(
      (await f.step({ reviewerModelBinding })).readiness.agentEvidence,
    ).toEqual([evidence]);
    f.world.baseRef = "another-target";
    expect(await f.step({ reviewerModelBinding })).toMatchObject({
      readiness: { headRevision: head, state: "ready", agentEvidence: [] },
      comment: "updated",
    });
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.comments[0]!.body).not.toContain(
      "Reviewer/implementer model family:",
    );
  });

  it("omits cached evidence when the final PR read sees a same-SHA retarget", async () => {
    const f = fixture();
    writePrReadinessEvidence(
      f.store,
      "ws",
      "p1",
      reviewerModelFamilyReadinessEvidence({
        revision: head,
        relationship: "different-family",
        evidenceDigest: "f".repeat(64),
      }),
    );
    f.world.finalBaseRef = "another-target";
    expect(
      await f.step({
        reviewerModelBinding: {
          headRef: "work/one",
          baseRef: "main",
          headRepository: "org/repo",
        },
      }),
    ).toMatchObject({ readiness: { state: "stale", agentEvidence: [] } });
    expect(f.world.comments[0]!.body).not.toContain(
      "Reviewer/implementer model family:",
    );
  });

  const proofCheck = {
    projectId: "api",
    label: "unit",
    executable: process.execPath,
    args: [],
    timeoutMs: 1000,
  };
  const produce = (
    store: ReturnType<typeof memoryStore>,
    overrides: Partial<
      Parameters<typeof produceFailBeforeFixReadinessEvidence>[0]
    > = {},
  ) =>
    produceFailBeforeFixReadinessEvidence({
      store,
      namespace: "ws",
      proposalId: "p1",
      policy: { testFileSuffixes: [".test.ts"], targetChecks: ["unit"] },
      checks: [proofCheck],
      repositoryRoot: process.cwd(),
      targetRevision: "b".repeat(40),
      headRevision: head,
      assertHead: async () => {},
      signal: new AbortController().signal,
      ...overrides,
    });
  const proof = (revision: string, outcome: "proved" | "unknown") => ({
    schemaVersion: 1 as const,
    outcome,
    reason: outcome === "proved" ? "executed-fail-before-fix" : "fixture",
    headRevision: revision,
    testFiles: [],
    platform: "fixture",
    runs: [],
  });
  const evidenceKey = (revision: string) =>
    prReadinessEvidenceKey("ws", "p1", revision, "fail-before-fix");

  it("produces one display-only fail-before-fix line per head without changing readiness state", async () => {
    const without = fixture();
    without.world.reviews = [];
    const baseline = await without.step();
    const f = fixture();
    f.world.reviews = [];
    const run = vi.fn(async (options: { headRevision: string }) =>
      proof(options.headRevision, "proved"),
    );
    expect(await produce(f.store, { run })).toBe("recorded");
    expect(run.mock.calls[0]![0]).toMatchObject({
      targetRevision: "b".repeat(40),
      headRevision: head,
      proofTestFiles: { suffixes: [".test.ts"] },
      targetChecks: [proofCheck],
      protectedChecks: [],
    });
    expect(await produce(f.store, { run })).toBe("retained");
    expect(run).toHaveBeenCalledTimes(1);
    const result = await f.step();
    expect(result.readiness.state).toBe(baseline.readiness.state);
    expect(result.readiness.agentEvidence).toEqual([
      expect.objectContaining({
        kind: "fail-before-fix",
        revision: head,
        outcome: "proved",
      }),
    ]);
    expect(f.world.comments[0]!.body).toContain(
      "Fail-before-fix: proved (executed-fail-before-fix) (evidence, not approval)",
    );
    expect(await produce(f.store, { run, headRevision: pushed })).toBe(
      "recorded",
    );
    expect(run).toHaveBeenCalledTimes(2);
    expect(f.store.read(evidenceKey(head)).value).toMatchObject({
      outcome: "proved",
    });
  });

  it("retains unknown proofs, discards a moved head and writes nothing on abort", async () => {
    const store = memoryStore();
    const run = vi.fn(async () => {
      throw new Error("Owned proof worktree cleanup failed");
    });
    expect(await produce(store, { run })).toBe("recorded");
    expect(store.read(evidenceKey(head)).value).toMatchObject({
      outcome: "unknown",
      line: "Fail-before-fix: unknown (proof run failed; outcome unknown)",
    });
    expect(
      await produce(store, {
        run: vi.fn(async () => proof(head, "proved")),
      }),
    ).toBe("retained");
    expect(store.read(evidenceKey(head)).value).toMatchObject({
      outcome: "unknown",
    });

    const unregistered = vi.fn();
    expect(
      await produce(store, {
        headRevision: pushed,
        run: unregistered,
        policy: { testFileSuffixes: [".test.ts"], targetChecks: ["missing"] },
      }),
    ).toBe("recorded");
    expect(unregistered).not.toHaveBeenCalled();
    expect(store.read(evidenceKey(pushed)).value).toMatchObject({
      outcome: "unknown",
    });

    const moved = "e".repeat(40);
    const fetchFailed = vi.fn();
    const ensureRevisions = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    expect(
      await produce(store, {
        headRevision: moved,
        run: fetchFailed,
        ensureRevisions,
      }),
    ).toBe("skipped");
    expect(ensureRevisions).toHaveBeenCalledWith(["b".repeat(40), moved]);
    expect(fetchFailed).not.toHaveBeenCalled();
    expect(store.read(evidenceKey(moved)).value).toBeNull();
    expect(
      await produce(store, {
        headRevision: moved,
        run: vi.fn(async () => proof(moved, "proved")),
        assertHead: async () => {
          throw new Error("PR head changed");
        },
      }),
    ).toBe("discarded");
    expect(store.read(evidenceKey(moved)).value).toBeNull();

    const controller = new AbortController();
    await expect(
      produce(store, {
        headRevision: moved,
        signal: controller.signal,
        run: vi.fn(async () => {
          controller.abort(new Error("cancelled"));
          throw new Error("Direct process canceled");
        }),
      }),
    ).rejects.toThrow();
    expect(store.read(evidenceKey(moved)).value).toBeNull();
  });

  it("classifies by approved labels only when kind labels are declared", async () => {
    const policy = {
      testFileSuffixes: [".test.ts"],
      targetChecks: ["unit"],
      kindLabels: {
        bugFix: ["bug"],
        feature: ["enhancement"],
        documentation: ["docs"],
        refactor: ["refactor"],
      },
    };
    const revision = (n: number) => n.toString(16).padStart(40, "0");
    const store = memoryStore();
    const run = vi.fn(async (options: { headRevision: string }) =>
      proof(options.headRevision, "proved"),
    );
    const outcomes: unknown[] = [];
    for (const [i, labels] of [
      ["enhancement"],
      [],
      ["bug", "docs"],
      undefined,
    ].entries()) {
      expect(
        await produce(store, {
          policy,
          labels,
          run,
          headRevision: revision(i),
        }),
      ).toBe("recorded");
      outcomes.push(store.read(evidenceKey(revision(i))).value);
    }
    expect(run).not.toHaveBeenCalled();
    expect(outcomes).toEqual([
      expect.objectContaining({
        outcome: "not-assessed",
        line: "Fail-before-fix: not-assessed (feature task (label enhancement))",
      }),
      expect.objectContaining({
        outcome: "unknown",
        line: "Fail-before-fix: unknown (task kind unclassified)",
      }),
      expect.objectContaining({
        outcome: "unknown",
        line: "Fail-before-fix: unknown (conflicting task kind labels)",
      }),
      expect.objectContaining({ outcome: "unknown" }),
    ]);
    for (const [i, [labels, kind]] of [
      [["bug"], "bug-fix"],
      [["docs"], "documentation"],
      [["refactor"], "refactor"],
    ].entries()) {
      await produce(store, {
        policy,
        labels: labels as string[],
        run,
        headRevision: revision(10 + i),
      });
      expect(run.mock.calls[i]![0]).toMatchObject({ kind });
    }
    const legacy = "d".repeat(40);
    await produce(store, {
      labels: ["enhancement"],
      run,
      headRevision: legacy,
    });
    expect(run.mock.calls[3]![0]).toMatchObject({ kind: "bug-fix" });
  });
});

describe("native ADO readiness step", () => {
  const reviewer = "00000000-0000-0000-0000-000000000002";
  const creatorId = "00000000-0000-0000-0000-000000000001";
  const adoProject: OrchestrationProject = {
    ...project,
    hub: {
      kind: "ado",
      organization: "org",
      project: "project",
      repository: "repo",
      pullRequest: 9,
    },
  };
  const ado = (status = 200) =>
    vi.fn(async (request: { url: string; method: string }) => {
      expect(request.method).toBe("GET");
      const url = request.url;
      if (status !== 200) return { status, body: null };
      if (url.includes("/pullrequests/9?"))
        return {
          status: 200,
          body: {
            status: "active",
            lastMergeSourceCommit: { commitId: head },
            repository: { id: "r", project: { id: "p" } },
            sourceRefName: "refs/heads/work/one",
            targetRefName: "refs/heads/main",
            createdBy: { id: creatorId },
            reviewers: [
              {
                id: reviewer,
                vote: 10,
                uniqueName: "r@example.com",
                descriptor: "aad.r",
              },
            ],
          },
        };
      if (url.includes("/policy/configurations?"))
        return {
          status: 200,
          body: {
            value: [
              {
                id: 4,
                isEnabled: true,
                isBlocking: true,
                type: { id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd" },
                settings: { minimumApproverCount: 1, resetOnSourcePush: true },
              },
            ],
          },
        };
      if (url.includes("/iterations?"))
        return {
          status: 200,
          body: {
            value: [
              {
                id: 1,
                sourceRefCommit: { commitId: head },
                author: { id: creatorId },
              },
            ],
          },
        };
      return { status: 200, body: { value: [] } };
    });
  const step = (
    transport: ReturnType<typeof ado>,
    store = memoryStore(),
    validate = vi.fn(async (revision: string) => validation(revision)),
  ) =>
    runNativeAdoPrReadinessStep({
      store,
      namespace: "ns",
      proposalId: "p1",
      project: adoProject,
      transport,
      headRevision: head,
      headRef: "work/one",
      baseRef: "main",
      authorizedApprovers: [reviewer],
      deadlineMs: 60_000,
      validate,
      signal: new AbortController().signal,
    });

  it("validates the head once, observes read-only and retains the record without a comment", async () => {
    const store = memoryStore();
    const validate = vi.fn(async (revision: string) => validation(revision));
    const result = await step(ado(), store, validate);
    expect(result.comment).toBe("disabled");
    expect(result.readiness).toMatchObject({ provider: "ado", state: "ready" });
    expect(validate).toHaveBeenCalledExactlyOnceWith(head);
    const retained = prReadinessRetainedSchema.parse(
      store.read(prReadinessKey("ns", "p1", 9)).value,
    );
    expect(retained.record.state).toBe("ready");
    expect(retained.comment).toBeUndefined();
  });

  it("reports HTTP failures as unknown, never ready", async () => {
    expect((await step(ado(403))).readiness.state).toBe("unknown");
  });

  it("bridges only GET Azure DevOps reads and rejects non-success", async () => {
    const read = adoReadinessTransport(ado(500));
    await expect(
      read(
        "https://dev.azure.com/org/project/_apis/x",
        new AbortController().signal,
      ),
    ).rejects.toThrow("HTTP 500");
    await expect(
      read("https://example.com/x", new AbortController().signal),
    ).rejects.toThrow("only Azure DevOps");
  });
});
