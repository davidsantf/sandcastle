import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrchestrationProject } from "./MultiProjectProtocol.js";
import {
  adoReadinessDeadlineReason,
  observeAdoPrReadiness,
  classifyAdoPrHumanApproval,
  adoPathFilterMatcher,
  classifyPrCodeOwnerApproval,
  codeOwnersPatternMatcher,
  classifyPrHumanApproval,
  classifyPrLastPushApproval,
  evaluatePrReadiness,
  failBeforeFixReadinessEvidence,
  isPrReadinessCurrent,
  observeGitHubPrReadiness,
  prReadinessRecordSchema,
  renderPrReadinessLines,
  reviewerModelFamilyReadinessEvidence,
} from "./OrchestrationPrReadiness.js";
import { notAssessedFailBeforeFixProof } from "./OrchestrationFailBeforeFix.js";
import { githubCliTransport } from "./MultiProjectHubs.js";

/** Routes `gh api` through a fake when set; everything else runs for real. */
const cli = vi.hoisted(() => ({
  route: undefined as
    | undefined
    | ((endpoint: string) => Promise<{ stdout: string } | { stderr: string }>),
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((command, args, options, callback) => {
      if (command !== "gh" || !cli.route)
        return actual.execFile(command, args, options, callback);
      void cli
        .route(args[1])
        .then((result) =>
          "stdout" in result
            ? callback(null, result.stdout, "")
            : callback(
                Object.assign(new Error("Command failed: gh api"), { code: 1 }),
                "",
                result.stderr,
              ),
        );
      return {};
    }),
  };
});
afterEach(() => {
  cli.route = undefined;
});

const head = "a".repeat(40);
const pushed = "c".repeat(40);
const stale = "b".repeat(40);
const baseSha = "d".repeat(40);
const author = { login: "author", id: 1, type: "User" };
const human = { login: "maintainer", id: 2, type: "User" };
const outsider = { login: "drive-by", id: 3, type: "User" };
const bot = { login: "copilot[bot]", id: 4, type: "Bot" };
const project: OrchestrationProject = {
  id: "api",
  repositoryRoot: process.cwd(),
  mode: "individual",
  hub: { kind: "github", repository: "org/repo", pullRequest: 7 },
};
const signal = () => new AbortController().signal;
const validation = (revision = head) => ({
  revision,
  configurationRevision: 1,
  commandsDigest: "d".repeat(64),
  state: "passed",
  evaluatedScope: 3,
  checks: [{ name: "unit", state: "passed", evaluatedScope: 3 }],
});
const approve = (
  user = human,
  commit = head,
  id = 10,
  submitted_at = "2026-01-02T00:00:00Z",
) => ({
  id,
  state: "APPROVED",
  commit_id: commit,
  submitted_at,
  user,
});

interface World {
  head: string;
  state: string;
  reviews: unknown[];
  checkConclusion: string;
  protection: Record<string, unknown>;
  /** Thrown by the classic protection read instead of returning `protection`. */
  protectionError?: string;
  /** Exact branch read; defaults to a commit-only shape. */
  branch?: Record<string, unknown>;
  permission: Record<string, string>;
  headRepo?: string;
  rules?: unknown[];
  pushActivity?: unknown;
  baseSha?: string;
  codeowners?: Record<string, string>;
  codeownersErrors?: unknown;
  files?: unknown[];
}
const world = (overrides: Partial<World> = {}): World => ({
  head,
  state: "open",
  reviews: [approve()],
  checkConclusion: "success",
  protection: {
    required_status_checks: { contexts: [], checks: [] },
    required_pull_request_reviews: { required_approving_review_count: 1 },
  },
  permission: { maintainer: "maintain", "drive-by": "read" },
  ...overrides,
});

/** Fake GitHub; `between` mutates the world after the first full read. */
const github = (initial: World, between?: (world: World) => void) => {
  const state = structuredClone(initial);
  let prReads = 0;
  return vi.fn(async (url: string) => {
    if (url === "/repos/org/repo/pulls/7") {
      prReads += 1;
      // Each read fetches the PR twice (readiness, then hub); 3 starts read two.
      if (prReads === 3) between?.(state);
      return {
        state: state.state,
        merged: false,
        head: {
          sha: state.head,
          ref: "work/one",
          ...(state.headRepo ? { repo: { full_name: state.headRepo } } : {}),
        },
        base: { ref: "main", sha: baseSha },
        user: author,
      };
    }
    if (url.includes("/protection")) {
      if (state.protectionError) throw new Error(state.protectionError);
      return state.protection;
    }
    if (url === "/repos/org/repo/branches/main")
      return state.branch ?? { commit: { sha: state.baseSha ?? baseSha } };
    if (url.includes("/rules/")) return state.rules ?? [];
    if (url.includes("/activity?")) {
      if (state.pushActivity === undefined) throw new Error("HTTP 404");
      return state.pushActivity;
    }
    const contents = /\/contents\/(.+)\?ref=/.exec(url);
    if (contents) {
      const text = state.codeowners?.[contents[1]!];
      if (text === undefined)
        throw new Error("GitHub workflow GET failed (404)");
      return {
        type: "file",
        encoding: "base64",
        size: text.length,
        content: Buffer.from(text).toString("base64"),
      };
    }
    if (url.includes("/codeowners/errors?"))
      return state.codeownersErrors ?? { errors: [] };
    const page = /\/pulls\/7\/files\?per_page=100&page=(\d+)$/.exec(url);
    if (page) {
      const start = (Number(page[1]) - 1) * 100;
      return (state.files ?? []).slice(start, start + 100);
    }
    if (url.includes("/check-runs")) return { total_count: 0, check_runs: [] };
    if (url.includes("/status?")) return { statuses: [] };
    if (url.includes("/issues/")) return { labels: [] };
    if (url.includes("/reviews?")) return state.reviews;
    const permission = /\/collaborators\/([^/]+)\/permission$/.exec(url);
    if (permission) {
      const login = decodeURIComponent(permission[1]!);
      const role = state.permission[login];
      if (!role) throw new Error("inaccessible");
      const user = [human, outsider, author, bot].find(
        (candidate) => candidate.login === login,
      )!;
      return { permission: role, role_name: role, user };
    }
    throw new Error(`unexpected ${url}`);
  });
};
const observe = (
  transport: Parameters<typeof observeGitHubPrReadiness>[0]["transport"],
  extra: Partial<Parameters<typeof observeGitHubPrReadiness>[0]> = {},
) =>
  observeGitHubPrReadiness({
    transport,
    project,
    signal: signal(),
    localValidation: validation(),
    ...extra,
  });

describe("exact-head PR readiness", () => {
  it("is ready only with an authorized human approval and passed local validation on the head", async () => {
    const transport = github(world());
    const record = await observe(transport, {
      expectations: { headRevision: head },
    });
    expect(record).toMatchObject({
      state: "ready",
      headRevision: head,
      humanApproval: {
        state: "approved",
        approvals: [{ login: "maintainer", id: 2, commitId: head }],
      },
      requiredChecks: { state: "none" },
      approvalSubstitute: false,
      mergeAuthorized: false,
    });
    expect(isPrReadinessCurrent(record, head)).toBe(true);
    expect(isPrReadinessCurrent(record, pushed)).toBe(false);
    // GET-only: the transport has no method, and no mutating endpoint is read.
    for (const [url] of transport.mock.calls)
      expect(url).not.toMatch(/\/merge|auto-merge|\/events$/);
  });

  it.each([
    ["bot approval", [approve(bot)], "pending"],
    ["author self-approval", [approve(author)], "pending"],
    ["unauthorized approver", [approve(outsider)], "pending"],
    ["stale approval", [approve(human, stale)], "pending"],
    [
      "dismissed approval",
      [approve(), { id: 11, state: "DISMISSED", commit_id: head, user: human }],
      "pending",
    ],
    [
      "changes requested",
      [
        approve(),
        { id: 11, state: "CHANGES_REQUESTED", commit_id: head, user: outsider },
      ],
      "blocked",
    ],
  ])("%s cannot satisfy the human gate", async (_, reviews, state) => {
    const record = await observe(github(world({ reviews })));
    expect(record.state).toBe(state);
    expect(record.humanApproval.approvals).toEqual([]);
  });

  it("keeps an approval through a later comment and requires one even without a review rule", async () => {
    const commented = await observe(
      github(
        world({
          reviews: [
            approve(),
            { id: 11, state: "COMMENTED", commit_id: head, user: human },
          ],
          protection: { required_status_checks: { contexts: [], checks: [] } },
        }),
      ),
    );
    expect(commented.state).toBe("ready");
    expect(commented.humanApproval.requiredCount).toBe(1);
    const none = await observe(
      github(
        world({
          reviews: [],
          protection: { required_status_checks: { contexts: [], checks: [] } },
        }),
      ),
    );
    expect(none.state).toBe("pending");
  });

  it("treats inaccessible authorization or truncated reviews as unknown", async () => {
    expect(
      (await observe(github(world({ permission: {} })))).humanApproval.state,
    ).toBe("unknown");
    const truncated = await observe(
      github(
        world({
          reviews: Array.from({ length: 100 }, (_, i) =>
            approve(human, head, i + 1),
          ),
        }),
      ),
    );
    expect(truncated.state).toBe("unknown");
  });

  it.each([
    ["missing", undefined, "pending"],
    ["other head", validation(stale), "stale"],
    ["failed", { ...validation(), state: "failed" }, "blocked"],
    ["reserved", { ...validation(), state: "reserved" }, "pending"],
    ["vacuous", { ...validation(), evaluatedScope: 0, checks: [] }, "unknown"],
  ])(
    "does not treat %s local validation as success",
    async (_, local, state) => {
      const record = await observe(github(world()), { localValidation: local });
      expect(record.state).toBe(state);
    },
  );

  it("reports pending or wrong-source required remote checks as conflicts, never passes", async () => {
    const transport = github(
      world({
        protection: {
          required_status_checks: {
            contexts: ["build"],
            checks: [{ context: "build", app_id: 42 }],
          },
          required_pull_request_reviews: { required_approving_review_count: 1 },
        },
      }),
    );
    const record = await observe(transport);
    expect(record.state).toBe("unknown");
    expect(record.remoteGateConflicts).toEqual(["build@42"]);
  });

  it.each([
    [
      "concurrent push",
      (w: World) => {
        w.head = pushed;
        w.reviews = [approve(human, pushed)];
      },
    ],
    ["PR closure", (w: World) => void (w.state = "closed")],
    [
      "review dismissal",
      (w: World) =>
        void w.reviews.push({
          id: 11,
          state: "DISMISSED",
          commit_id: head,
          user: human,
        }),
    ],
    [
      "out-of-order late review",
      (w: World) =>
        void w.reviews.unshift({
          id: 5,
          state: "CHANGES_REQUESTED",
          commit_id: head,
          user: outsider,
        }),
    ],
    [
      "changed check result",
      (w: World) => {
        w.protection = {
          ...w.protection,
          required_status_checks: { contexts: ["lint"], checks: [] },
        };
      },
    ],
  ])("is stale when %s happens between reads", async (_, between) => {
    const record = await observe(github(world(), between), {
      localValidation: validation(),
    });
    expect(record.state).toBe("stale");
    expect(record.reasons[0]).toContain("changed between reads");
  });

  it("is stale when the PR head differs from the host-expected revision", async () => {
    const record = await observe(github(world()), {
      expectations: { headRevision: pushed },
    });
    expect(record.state).toBe("stale");
  });

  it("drops agent evidence for another head and never lets it satisfy the human gate", async () => {
    const proof = notAssessedFailBeforeFixProof({
      headRevision: head,
      reason: "feature task",
    });
    const family = reviewerModelFamilyReadinessEvidence({
      revision: stale,
      relationship: "different-family",
      evidenceDigest: "e".repeat(64),
    });
    const record = await observe(github(world({ reviews: [] })), {
      agentEvidence: [failBeforeFixReadinessEvidence(proof), family],
    });
    expect(record.state).toBe("pending");
    expect(record.humanApproval.state).toBe("pending");
    expect(record.agentEvidence.map((item) => item.kind)).toEqual([
      "fail-before-fix",
    ]);
    expect(renderPrReadinessLines(record)).toContain(
      "Fail-before-fix: not-assessed (feature task) (evidence, not approval)",
    );
  });

  it("lets a required agent-evidence policy block but never unblock", async () => {
    const family = (relationship: "same-family" | "different-family") =>
      reviewerModelFamilyReadinessEvidence({
        revision: head,
        relationship,
        evidenceDigest: "e".repeat(64),
      });
    const policy = {
      requiredAgentEvidence: [
        {
          kind: "reviewer-model-family" as const,
          accept: ["different-family"],
        },
      ],
    };
    expect(
      (
        await observe(github(world()), {
          agentEvidence: [family("same-family")],
          expectations: policy,
        })
      ).state,
    ).toBe("blocked");
    expect(
      (await observe(github(world()), { expectations: policy })).state,
    ).toBe("pending");
    expect(
      (
        await observe(github(world({ reviews: [] })), {
          agentEvidence: [family("different-family")],
          expectations: policy,
        })
      ).state,
    ).toBe("pending");
  });

  it("rejects a contradictory ready record and reports ADO as unknown", async () => {
    const ready = await observe(github(world()));
    expect(
      prReadinessRecordSchema.safeParse({
        ...ready,
        humanApproval: { ...ready.humanApproval, approvals: [] },
      }).success,
    ).toBe(false);
    const ado = await observeGitHubPrReadiness({
      transport: vi.fn(),
      project: {
        ...project,
        hub: {
          kind: "ado",
          organization: "o",
          project: "p",
          repository: "r",
          pullRequest: 7,
        },
      },
      signal: signal(),
      localValidation: validation(),
    });
    expect(ado.state).toBe("unknown");
  });

  it("classifies approvals purely by latest decisive review per reviewer id", () => {
    const renamed = { ...human, login: "renamed" };
    expect(
      classifyPrHumanApproval({
        reviews: [
          { id: 2, state: "APPROVED", commit_id: head, user: renamed },
          { id: 1, state: "CHANGES_REQUESTED", commit_id: head, user: human },
        ],
        headRevision: head,
        authorId: 1,
        configuredCount: 0,
        authorization: { 2: "authorized" },
      }),
    ).toMatchObject({ state: "approved", requiredCount: 1 });
    expect(
      evaluatePrReadiness({
        repository: "org/repo",
        pullRequest: 7,
        pr: null,
        checks: null,
        humanApproval: { state: "approved", requiredCount: 1, approvals: [] },
        localValidation: validation(),
        observationDigest: null,
      }).state,
    ).toBe("unknown");
  });
});

describe("latest-push approval and named unknown policies", () => {
  const push = (
    actor: { id: number; type: string } | null,
    after = head,
    timestamp = "2026-01-01T00:00:00Z",
  ) => [{ id: 1, after, timestamp, activity_type: "push", actor }];
  const lastPushWorld = (overrides: Partial<World> = {}) =>
    world({
      headRepo: "fork/repo",
      protection: {
        required_status_checks: { contexts: [], checks: [] },
        required_pull_request_reviews: {
          required_approving_review_count: 1,
          require_last_push_approval: true,
        },
      },
      ...overrides,
    });

  it("is ready when a human other than the pusher approves the head", async () => {
    const transport = github(lastPushWorld({ pushActivity: push(bot) }));
    const record = await observe(transport);
    expect(record.state).toBe("ready");
    // The push is read from the head repository, GET-only, newest first.
    expect(
      transport.mock.calls.filter(([url]) => url.includes("/activity?")),
    ).toEqual(
      Array(2).fill([
        "/repos/fork/repo/activity?ref=refs%2Fheads%2Fwork%2Fone&direction=desc&per_page=1",
        expect.anything(),
      ]),
    );
  });

  it("never counts the pusher's own approval", async () => {
    const record = await observe(
      github(lastPushWorld({ pushActivity: push(human) })),
    );
    expect(record.state).toBe("pending");
    expect(record.humanApproval.state).toBe("approved");
    expect(record.reasons).toContain(
      "latest push needs approval from someone other than the pusher",
    );
  });

  it.each([
    ["unobservable activity", undefined],
    ["a push to another revision", push(bot, stale)],
    ["an unknown pusher", push(null)],
    ["no push", []],
  ])("is unknown on %s", async (_, pushActivity) => {
    const record = await observe(github(lastPushWorld({ pushActivity })));
    expect(record.state).toBe("unknown");
    expect(record.reasons).toContain(
      "latest push to the head is unobservable or not at the head",
    );
  });

  it("never counts an approval of the same SHA from before the latest push", async () => {
    // A approved, pushed B, then force-pushed back to A after the approval.
    const record = await observe(
      github(
        lastPushWorld({
          pushActivity: [
            {
              ...push(bot, head, "2026-01-03T00:00:00Z")[0],
              activity_type: "force_push",
            },
          ],
        }),
      ),
    );
    expect(record.state).toBe("pending");
    const untimed = await observe(
      github(
        lastPushWorld({
          reviews: [{ ...approve(), submitted_at: null }],
          pushActivity: push(bot),
        }),
      ),
    );
    expect(untimed.state).toBe("unknown");
  });

  it("is unknown without a bound head repository", async () => {
    const record = await observe(
      github(lastPushWorld({ headRepo: undefined, pushActivity: push(bot) })),
    );
    expect(record.state).toBe("unknown");
  });

  it("is stale when a push lands between reads", async () => {
    const record = await observe(
      github(lastPushWorld({ pushActivity: push(bot) }), (w) => {
        w.pushActivity = push(author);
      }),
    );
    expect(record.state).toBe("stale");
  });

  it("names policies readiness does not evaluate", async () => {
    const record = await observe(
      github(
        lastPushWorld({
          pushActivity: push(bot),
          protection: {
            required_status_checks: { contexts: [], checks: [] },
            required_pull_request_reviews: {
              required_approving_review_count: 1,
              require_code_owner_reviews: true,
              require_last_push_approval: true,
            },
            required_linear_history: { enabled: true },
          },
          rules: [{ type: "merge_queue", parameters: {} }],
        }),
      ),
    );
    expect(record.state).toBe("unknown");
    expect(record.reasons).toContain(
      "repository policy not evaluated: linear-history, rule:merge_queue",
    );
  });

  it("keeps policiesKnown false for other hub consumers", async () => {
    const { createGitHubOrchestrationHub } =
      await import("./MultiProjectHubs.js");
    const evidence = await createGitHubOrchestrationHub(
      github(lastPushWorld({ pushActivity: push(bot) })),
    )(project, signal());
    expect(evidence).toMatchObject({
      policiesKnown: false,
      unknownPolicies: ["last-push-approval"],
    });
  });

  it("classifies the latest push purely", () => {
    const approvals = [
      { id: 2, commitId: head, submittedAt: "2026-01-02T00:00:00Z" },
    ];
    expect(
      classifyPrLastPushApproval({
        activity: push({ id: 3, type: "User" }),
        headRevision: head,
        approvals,
      }).state,
    ).toBe("satisfied");
    expect(
      classifyPrLastPushApproval({
        activity: push({ id: 3, type: "User" }),
        headRevision: head,
        approvals: [{ ...approvals[0]!, commitId: stale }],
      }).state,
    ).toBe("pending");
    expect(
      classifyPrLastPushApproval({
        activity: [{ ...push(bot)[0], activity_type: "force_push" }],
        headRevision: head,
        approvals,
      }).state,
    ).toBe("satisfied");
    expect(
      classifyPrLastPushApproval({
        activity: [{ ...push(bot)[0], activity_type: "pr_merge" }],
        headRevision: head,
        approvals,
      }).state,
    ).toBe("unknown");
  });
});

describe("opt-in unprotected GitHub target (#151)", () => {
  const notProtected =
    "GitHub workflow GET failed (404); outcome may be unknown";
  const branch = {
    name: "main",
    commit: { sha: baseSha },
    protected: false,
    protection: {
      enabled: false,
      required_status_checks: {
        enforcement_level: "off",
        contexts: [],
        checks: [],
      },
    },
  };
  const unprotectedTarget = { repository: "org/repo", baseRef: "main" };
  const unprotectedWorld = (overrides: Partial<World> = {}) =>
    world({ protectionError: notProtected, branch, ...overrides });

  it("stays unknown by default when the base has no protection", async () => {
    const record = await observe(github(unprotectedWorld()));
    expect(record.state).toBe("unknown");
    expect(record.humanApproval.state).toBe("unknown");
    expect(record.requiredChecks.state).toBe("unknown");
    expect(record.reasons).toContain("review policy unknown");
  });

  it("is ready only with an authorized non-author human approval on the exact head", async () => {
    const transport = github(unprotectedWorld());
    const record = await observe(transport, { unprotectedTarget });
    expect(record).toMatchObject({
      state: "ready",
      humanApproval: {
        state: "approved",
        requiredCount: 1,
        approvals: [{ login: "maintainer", id: 2, commitId: head }],
      },
      requiredChecks: { state: "none", required: [] },
      approvalSubstitute: false,
      mergeAuthorized: false,
    });
    const urls = transport.mock.calls.map(([url]) => url);
    expect(urls).toContain("/repos/org/repo/branches/main/protection");
    expect(urls).toContain("/repos/org/repo/branches/main");
  });

  it.each([
    ["no review", []],
    ["a bot approval", [approve(bot)]],
    ["an author self-approval", [approve(author)]],
    ["an unauthorized approval", [approve(outsider)]],
    ["a stale-head approval", [approve(human, stale)]],
  ])("stays pending with %s, even with agent evidence", async (_, reviews) => {
    const record = await observe(github(unprotectedWorld({ reviews })), {
      unprotectedTarget,
      agentEvidence: [
        failBeforeFixReadinessEvidence(
          notAssessedFailBeforeFixProof({
            headRevision: head,
            reason: "feature task",
          }),
        ),
        reviewerModelFamilyReadinessEvidence({
          revision: head,
          relationship: "different-family",
          evidenceDigest: "e".repeat(64),
        }),
      ],
    });
    expect(record.state).toBe("pending");
    expect(record.humanApproval).toMatchObject({
      state: "pending",
      approvals: [],
    });
  });

  it.each([
    [
      "a permission failure",
      {
        protectionError:
          "GitHub workflow GET failed (403); outcome may be unknown",
      },
    ],
    [
      "a transport failure",
      { protectionError: "GitHub read failed; check host gh authentication" },
    ],
    ["a 404 without branch evidence", { branch: { commit: { sha: baseSha } } }],
    ["a protected branch", { branch: { ...branch, protected: true } }],
    [
      "enabled protection",
      { branch: { ...branch, protection: { enabled: true } } },
    ],
    ["a different branch name", { branch: { ...branch, name: "other" } }],
    ["a malformed branch", { branch: { ...branch, protected: "false" } }],
    ["applicable rules", { rules: [{ type: "deletion", parameters: {} }] }],
    [
      "a malformed rules read",
      { rules: { type: "deletion" } as unknown as unknown[] },
    ],
  ] as const)("stays unknown on %s", async (_, overrides) => {
    const record = await observe(
      github(unprotectedWorld(overrides as Partial<World>)),
      { unprotectedTarget },
    );
    expect(record.state).toBe("unknown");
    expect(record.humanApproval.state).toBe("unknown");
  });

  it.each([
    ["another repository", { repository: "org/other", baseRef: "main" }],
    ["another base", { repository: "org/repo", baseRef: "release" }],
  ])("does not apply to %s", async (_, target) => {
    const record = await observe(github(unprotectedWorld()), {
      unprotectedTarget: target,
    });
    expect(record.state).toBe("unknown");
    expect(record.requiredChecks.state).toBe("unknown");
  });

  it("lets the required-check hub report known empty policy only when opted in", async () => {
    const { createGitHubOrchestrationHub } =
      await import("./MultiProjectHubs.js");
    const transport = github(unprotectedWorld());
    expect(
      await createGitHubOrchestrationHub(transport)(project, signal()),
    ).toMatchObject({ policiesKnown: false, revision: "" });
    expect(
      await createGitHubOrchestrationHub(transport, { unprotectedTarget })(
        project,
        signal(),
      ),
    ).toEqual({
      revision: head,
      policiesKnown: true,
      required: [],
      checks: [],
      labels: [],
    });
  });

  it("is stale when the base becomes protected between reads", async () => {
    const record = await observe(
      github(unprotectedWorld(), (state) => {
        delete state.protectionError;
        state.branch = { ...branch, protected: true };
      }),
      { unprotectedTarget },
    );
    expect(record.state).toBe("stale");
  });
});

describe("unprotected-target opt-in through githubCliTransport (#151)", () => {
  const branch = {
    name: "main",
    commit: { sha: baseSha },
    protected: false,
    protection: { enabled: false },
  };
  const unprotectedTarget = { repository: "org/repo", baseRef: "main" };
  /** Serves the fake world as real `gh api` stdout/stderr. */
  const viaCli = (
    overrides: Partial<World> = {},
    rawProtection?: string,
  ): typeof githubCliTransport => {
    const fake = github(
      world({
        protectionError: "gh: Branch not protected (HTTP 404)",
        branch,
        ...overrides,
      }),
    );
    cli.route = async (endpoint) => {
      if (rawProtection !== undefined && endpoint.endsWith("/protection"))
        return { stdout: rawProtection };
      try {
        return { stdout: JSON.stringify(await fake(endpoint)) };
      } catch (error) {
        return { stderr: (error as Error).message };
      }
    };
    return githubCliTransport;
  };

  it("keeps only a recognized HTTP status from gh stderr", async () => {
    viaCli({
      protectionError: "gh: Not Found secret-fixture-value (HTTP 404)",
    });
    const failure = githubCliTransport(
      "/repos/org/repo/branches/main/protection",
      signal(),
    );
    await expect(failure).rejects.toThrow(/^GitHub read failed \(404\);/);
    await expect(failure).rejects.not.toThrow(/secret-fixture-value/);
  });

  it("stays unknown on a 404 when the opt-in is off", async () => {
    const record = await observe(viaCli());
    expect(record.state).toBe("unknown");
    expect(record.reasons).toContain("review policy unknown");
  });

  it("engages the opt-in on a verified 404, still requiring a human approval", async () => {
    expect(await observe(viaCli(), { unprotectedTarget })).toMatchObject({
      state: "ready",
      humanApproval: { state: "approved", requiredCount: 1 },
      requiredChecks: { state: "none" },
      approvalSubstitute: false,
      mergeAuthorized: false,
    });
    const pending = await observe(viaCli({ reviews: [approve(bot)] }), {
      unprotectedTarget,
      agentEvidence: [
        reviewerModelFamilyReadinessEvidence({
          revision: head,
          relationship: "different-family",
          evidenceDigest: "e".repeat(64),
        }),
      ],
    });
    expect(pending.state).toBe("pending");
    expect(pending.humanApproval.state).toBe("pending");
  });

  it.each([
    ["a 403", { protectionError: "gh: Forbidden (HTTP 403)" }, undefined],
    [
      "a network failure",
      {
        protectionError:
          "error connecting to api.github.com\ncheck your internet connection",
      },
      undefined,
    ],
    ["malformed output", {}, "<html>not json</html>"],
    [
      "a 404 without branch evidence",
      { branch: { commit: { sha: baseSha } } },
      undefined,
    ],
  ] as const)(
    "stays unknown with the opt-in on %s, never ready",
    async (_, overrides, raw) => {
      const record = await observe(viaCli(overrides as Partial<World>, raw), {
        unprotectedTarget,
      });
      expect(record.state).toBe("unknown");
      expect(record.humanApproval.state).toBe("unknown");
    },
  );

  it("lets the default-transport hub report known empty policy only when opted in", async () => {
    const { createGitHubOrchestrationHub } =
      await import("./MultiProjectHubs.js");
    viaCli();
    expect(
      await createGitHubOrchestrationHub()(project, signal()),
    ).toMatchObject({ policiesKnown: false, revision: "" });
    expect(
      await createGitHubOrchestrationHub(undefined, { unprotectedTarget })(
        project,
        signal(),
      ),
    ).toMatchObject({ revision: head, policiesKnown: true, required: [] });
  });
});

describe("ADO human-gate readiness (pure)", () => {
  const guid = (n: number) =>
    `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  const creator = guid(1);
  const reviewer = guid(2);
  const second = guid(3);
  const person = (id: string, vote: number, extra = {}) => ({
    id,
    vote,
    uniqueName: `${id}@example.com`,
    descriptor: `aad.${id}`,
    ...extra,
  });
  const minimum = (settings: Record<string, unknown> = {}) => ({
    id: 4,
    isEnabled: true,
    isBlocking: true,
    type: { id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd" },
    settings: { minimumApproverCount: 1, resetOnSourcePush: true, ...settings },
  });
  const requiredPolicy = (settings: Record<string, unknown>) => ({
    id: 5,
    isEnabled: true,
    isBlocking: true,
    type: { id: "fd2167ab-b0be-447a-8ec8-39368250530e" },
    settings,
  });
  const classify = (
    overrides: {
      reviewers?: unknown[];
      policies?: unknown[];
      iterationCommit?: string;
      pusher?: string | null;
      authorization?: Record<string, "authorized" | "unauthorized" | "unknown">;
      changes?: unknown;
      evaluations?: unknown;
    } = {},
  ) =>
    classifyAdoPrHumanApproval({
      pullRequest: {
        status: "active",
        createdBy: { id: creator },
        lastMergeSourceCommit: { commitId: head },
        reviewers: overrides.reviewers ?? [person(reviewer, 10)],
      },
      latestIteration: {
        sourceRefCommit: { commitId: overrides.iterationCommit ?? head },
        author:
          overrides.pusher === null
            ? null
            : { id: overrides.pusher ?? creator },
      },
      policies: overrides.policies ?? [minimum()],
      headRevision: head,
      authorization: overrides.authorization ?? {
        [reviewer]: "authorized",
        [second]: "authorized",
        [creator]: "authorized",
      },
      changes: overrides.changes,
      evaluations: overrides.evaluations,
    });

  it("approves only an authorized human vote bound to the head by reset-on-push", () => {
    expect(classify()).toMatchObject({
      state: "approved",
      requiredCount: 1,
      approvals: [{ id: reviewer, commitId: head }],
    });
    expect(classify({ reviewers: [person(reviewer, 5)] }).state).toBe(
      "approved",
    );
  });

  it.each([
    ["no minimum-reviewer policy", { policies: [] }],
    [
      "votes not reset on push",
      { policies: [minimum({ resetOnSourcePush: false })] },
    ],
    [
      "only a last-iteration vote requirement",
      {
        policies: [
          minimum({
            resetOnSourcePush: false,
            requireVoteOnLastIteration: true,
          }),
        ],
      },
    ],
    ["a latest iteration that is not the head", { iterationCommit: stale }],
    ["unknown reviewer authorization", { authorization: {} }],
    [
      "a blocked last pusher that is unobservable",
      { policies: [minimum({ blockLastPusherVote: true })], pusher: null },
    ],
    [
      "a required reviewer group",
      {
        reviewers: [
          person(reviewer, 10),
          person(second, 10, { isContainer: true }),
        ],
        policies: [
          minimum(),
          requiredPolicy({ requiredReviewerIds: [second] }),
        ],
      },
    ],
    [
      "a file-filtered required-reviewer policy",
      {
        policies: [
          minimum(),
          requiredPolicy({
            requiredReviewerIds: [reviewer],
            filenamePatterns: ["/src/*"],
          }),
        ],
      },
    ],
  ])("is unknown with %s", (_, overrides) => {
    expect(classify(overrides).state).toBe("unknown");
  });

  it.each([
    ["the creator", [person(creator, 10)]],
    ["a group", [person(reviewer, 10, { isContainer: true })]],
    ["a service identity", [person(reviewer, 10, { descriptor: "svc.build" })]],
    ["a declined reviewer", [person(reviewer, 10, { hasDeclined: true })]],
    ["no vote", [person(reviewer, 0)]],
  ])("never counts %s", (_, reviewers) => {
    expect(classify({ reviewers })).toMatchObject({
      state: "pending",
      approvals: [],
    });
  });

  it("never counts an unauthorized reviewer or the blocked last pusher", () => {
    expect(
      classify({ authorization: { [reviewer]: "unauthorized" } }).state,
    ).toBe("pending");
    expect(
      classify({
        policies: [minimum({ blockLastPusherVote: true })],
        pusher: reviewer,
      }).state,
    ).toBe("pending");
  });

  it.each([-10, -5])("treats a %i vote as changes requested", (vote) => {
    expect(
      classify({ reviewers: [person(reviewer, 10), person(second, vote)] })
        .state,
    ).toBe("changes-requested");
  });

  it("never counts one identity listed twice as two approvals", () => {
    const policies = [minimum({ minimumApproverCount: 2 })];
    expect(
      classify({
        reviewers: [person(reviewer, 10), person(reviewer.toUpperCase(), 10)],
        policies,
      }).state,
    ).toBe("unknown");
    const ready = adoReadiness(classify());
    expect(
      prReadinessRecordSchema.safeParse({
        ...ready,
        humanApproval: {
          ...ready.humanApproval,
          requiredCount: 2,
          approvals: [
            ready.humanApproval.approvals[0],
            { ...ready.humanApproval.approvals[0], id: reviewer.toUpperCase() },
          ],
        },
      }).success,
    ).toBe(false);
  });

  it("requires every required reviewer and the minimum count", () => {
    const policies = [
      minimum({ minimumApproverCount: 2 }),
      requiredPolicy({ requiredReviewerIds: [second] }),
    ];
    expect(
      classify({
        reviewers: [person(reviewer, 10), person(second, 0)],
        policies,
      }),
    ).toMatchObject({ state: "pending", requiredCount: 2 });
    expect(
      classify({
        reviewers: [person(reviewer, 10), person(second, 10)],
        policies,
      }).state,
    ).toBe("approved");
  });

  describe("path-filtered required reviewers", () => {
    const changed = (...paths: (string | [string, string])[]) => ({
      changeEntries: paths.map((path) =>
        Array.isArray(path)
          ? { item: { path: path[0] }, originalPath: path[1] }
          : { item: { path } },
      ),
      nextSkip: 0,
      nextTop: 0,
    });
    const notApplicable = [
      { configuration: { id: 5, revision: 3 }, status: "notApplicable" },
    ];
    const filtered = (patterns: string[] = ["/src/*"]) => [
      minimum(),
      {
        ...requiredPolicy({
          requiredReviewerIds: [second],
          filenamePatterns: patterns,
        }),
        revision: 3,
      },
    ];

    it.each([
      ["/src/*", "/src/a.ts", true],
      ["/src/*", "/src/deep/a.ts", true],
      ["/src/*", "/SRC/A.ts", true],
      ["/src/*", "/srcx/a.ts", false],
      ["/src/*", "/lib/src/a.ts", false],
      ["*.cs", "/a/b/c.cs", true],
      ["*.cs", "/a/b/c.ts", false],
      ["/WebApp/Models/Data.cs", "/WebApp/Models/Data.cs", true],
      ["/docs", "/docs/a.md", true],
      ["/docs/", "/docs/a.md", true],
      ["/docs", "/docsx/a.md", false],
      ["docs", "/a/docs/x.md", true],
      ["/", "/anything", true],
    ])("over-matches %s against %s as %s", (pattern, path, expected) => {
      expect(adoPathFilterMatcher(pattern)!(path)).toBe(expected);
    });

    it.each(["!/docs/*", "/a?.ts", "/[ab].ts", "\\x", "   "])(
      "refuses %s",
      (pattern) => {
        expect(adoPathFilterMatcher(pattern)).toBeNull();
      },
    );

    it("enforces a policy whose filter matches a changed path or a rename source", () => {
      for (const changes of [
        changed("/docs/a.md", "/src/a.ts"),
        changed(["/lib/new.ts", "/src/old.ts"]),
      ]) {
        expect(
          classify({
            reviewers: [person(reviewer, 10), person(second, 0)],
            policies: filtered(),
            changes,
            evaluations: notApplicable,
          }).state,
        ).toBe("pending");
        expect(
          classify({
            reviewers: [person(reviewer, 10), person(second, 10)],
            policies: filtered(),
            changes,
          }).state,
        ).toBe("approved");
      }
      expect(
        classify({
          reviewers: [person(reviewer, 10), person(second, 0)],
          policies: filtered(["/docs/*;/src/*"]),
          changes: changed("/src/a.ts"),
        }).state,
      ).toBe("pending");
    });

    it("skips a non-matching policy only when ADO also reports it not applicable", () => {
      expect(
        classify({
          policies: filtered(),
          changes: changed("/docs/a.md"),
          evaluations: notApplicable,
        }).state,
      ).toBe("approved");
    });

    it.each([
      ["no changes", { changes: undefined, evaluations: notApplicable }],
      [
        "a truncated change list",
        {
          changes: { ...changed("/docs/a.md"), nextSkip: 1, nextTop: 1 },
          evaluations: notApplicable,
        },
      ],
      [
        "2000 changes",
        {
          changes: changed(
            ...Array.from({ length: 2_000 }, (_, i) => `/docs/${i}.md`),
          ),
          evaluations: notApplicable,
        },
      ],
      [
        "a change without a path",
        {
          changes: { changeEntries: [{ item: {} }] },
          evaluations: notApplicable,
        },
      ],
      ["no ADO evaluation", { changes: changed("/docs/a.md") }],
      [
        "an ADO evaluation that applies",
        {
          changes: changed("/docs/a.md"),
          evaluations: [{ ...notApplicable[0], status: "queued" }],
        },
      ],
      [
        "an evaluation of another policy revision",
        {
          changes: changed("/docs/a.md"),
          evaluations: [
            { configuration: { id: 5, revision: 2 }, status: "notApplicable" },
          ],
        },
      ],
      [
        "duplicate evaluations",
        {
          changes: changed("/docs/a.md"),
          evaluations: [...notApplicable, ...notApplicable],
        },
      ],
    ])("is unknown with %s", (_, overrides) => {
      expect(classify({ policies: filtered(), ...overrides }).state).toBe(
        "unknown",
      );
    });

    it("is unknown for exclusions and malformed filters", () => {
      for (const patterns of [["/src/*", "!/src/gen/*"], ["/a?.ts"]])
        expect(
          classify({
            policies: filtered(patterns),
            changes: changed("/docs/a.md"),
            evaluations: notApplicable,
          }).state,
        ).toBe("unknown");
      expect(
        classify({
          policies: [
            minimum(),
            requiredPolicy({
              requiredReviewerIds: [second],
              filenamePatterns: "/src/*",
            }),
          ],
          changes: changed("/docs/a.md"),
          evaluations: notApplicable,
        }).state,
      ).toBe("unknown");
    });
  });

  const adoHub = (unknownPolicies: string[]) => ({
    revision: head,
    policiesKnown: false,
    required: ["policy:4", "policy:6"],
    checks: [
      { name: "policy:4", state: "unknown" as const },
      { name: "policy:6", state: "passed" as const },
    ],
    labels: [],
    unknownPolicies,
  });
  const adoReadiness = (
    humanApproval: ReturnType<typeof classifyAdoPrHumanApproval>,
    unknownPolicies = ["ado-human-gate:4"],
    agentEvidence: unknown[] = [],
  ) =>
    evaluatePrReadiness({
      provider: "ado",
      repository: "org/project/repo",
      pullRequest: 9,
      pr: {
        state: "open",
        merged: false,
        headRevision: head,
        headRef: "work/one",
        baseRef: "main",
        authorId: creator,
      },
      checks: adoHub(unknownPolicies),
      humanApproval,
      localValidation: validation(),
      agentEvidence,
      observationDigest: "e".repeat(64),
    });

  it("evaluates ADO reviewer policies only through the human gate", () => {
    const record = adoReadiness(classify());
    expect(record).toMatchObject({
      provider: "ado",
      state: "ready",
      requiredChecks: { state: "passed", required: ["policy:6"] },
      humanApproval: { approvals: [{ id: reviewer }] },
      approvalSubstitute: false,
      mergeAuthorized: false,
    });
    expect(prReadinessRecordSchema.safeParse(record).success).toBe(true);
  });

  it("keeps other unknown ADO policies unknown and never lets agent evidence approve", () => {
    expect(
      adoReadiness(classify(), ["ado-human-gate:4", "ado-policy:6"]),
    ).toMatchObject({
      state: "unknown",
      reasons: ["repository policy not evaluated: ado-policy:6"],
    });
    const proof = failBeforeFixReadinessEvidence(
      notAssessedFailBeforeFixProof({
        headRevision: head,
        reason: "feature task",
      }),
    );
    expect(
      adoReadiness(classify({ reviewers: [] }), undefined, [proof]).state,
    ).toBe("pending");
  });

  it("names ADO reviewer policies in the hub without changing other policies", async () => {
    const { createAdoOrchestrationHub } = await import("./MultiProjectHubs.js");
    const transport = vi.fn(async (url: string) => {
      if (url.includes("/configurations?"))
        return {
          value: [{ ...minimum(), isEnabled: true, isBlocking: true }],
        };
      if (url.includes("/evaluations?"))
        return { value: [{ configuration: { id: 4 }, status: "approved" }] };
      if (url.includes("/statuses?") || url.includes("/labels?"))
        return { value: [] };
      if (url.includes("/iterations?")) return { value: [] };
      return {
        status: "active",
        lastMergeSourceCommit: { commitId: head },
        repository: { id: "repo-id", project: { id: "project-id" } },
        sourceRefName: "refs/heads/work/one",
        targetRefName: "refs/heads/main",
      };
    });
    const evidence = await createAdoOrchestrationHub(transport)(
      {
        ...project,
        hub: {
          kind: "ado",
          organization: "org",
          project: "project",
          repository: "repo",
          pullRequest: 9,
        },
      },
      signal(),
    );
    expect(evidence).toMatchObject({
      policiesKnown: false,
      required: ["policy:4"],
      unknownPolicies: ["ado-human-gate:4"],
    });
  });
});

describe("ADO readiness observer (GET-only)", () => {
  const guid = (n: number) =>
    `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  const creator = guid(1);
  const reviewer = guid(2);
  const outsiderId = guid(3);
  const base = "https://dev.azure.com/org/project";
  const prUrl = `${base}/_apis/git/repositories/repo/pullrequests/9`;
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
  const person = (id: string, vote: number) => ({
    id,
    vote,
    uniqueName: `${id}@example.com`,
    descriptor: `aad.${id}`,
  });
  interface AdoWorld {
    head: string;
    iterationHead: string;
    status: string;
    reviewers: unknown[];
    resetOnSourcePush: boolean;
    pathFilter?: { patterns: string[]; changed: string[]; status: string };
  }
  const adoWorld = (overrides: Partial<AdoWorld> = {}): AdoWorld => ({
    head,
    iterationHead: head,
    status: "active",
    reviewers: [person(reviewer, 10)],
    resetOnSourcePush: true,
    ...overrides,
  });
  /** Fake ADO; `between` mutates after the first full read, `hang` never answers. */
  const ado = (
    initial: AdoWorld,
    options: {
      between?: (world: AdoWorld) => void;
      hang?: string;
      fail?: string;
      hubHead?: string;
    } = {},
  ) => {
    const state = structuredClone(initial);
    let prReads = 0;
    return vi.fn(async (url: string, _signal: AbortSignal) => {
      expect(url.startsWith("https://dev.azure.com/")).toBe(true);
      if (options.hang && url.includes(options.hang))
        return new Promise<never>(() => {});
      if (options.fail && url.includes(options.fail))
        throw new Error("ADO readiness read failed with HTTP 503");
      if (url === `${prUrl}?api-version=7.1`) {
        prReads += 1;
        // Each read fetches the PR twice (direct, then hub); 3 starts read two.
        if (prReads === 3) options.between?.(state);
        return {
          status: state.status,
          lastMergeSourceCommit: {
            commitId:
              prReads % 2 === 0 && options.hubHead
                ? options.hubHead
                : state.head,
          },
          repository: { id: "repo-id", project: { id: "project-id" } },
          sourceRefName: "refs/heads/work/one",
          targetRefName: "refs/heads/main",
          createdBy: { id: creator },
          reviewers: state.reviewers,
        };
      }
      if (url.includes("/policy/configurations?"))
        return {
          value: [
            {
              id: 4,
              isEnabled: true,
              isBlocking: true,
              type: { id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd" },
              settings: {
                minimumApproverCount: 1,
                resetOnSourcePush: state.resetOnSourcePush,
              },
            },
            ...(state.pathFilter
              ? [
                  {
                    id: 5,
                    isEnabled: true,
                    isBlocking: true,
                    type: { id: "fd2167ab-b0be-447a-8ec8-39368250530e" },
                    settings: {
                      requiredReviewerIds: [outsiderId],
                      filenamePatterns: state.pathFilter.patterns,
                    },
                  },
                ]
              : []),
          ],
        };
      if (url.includes("/evaluations?"))
        return {
          value: state.pathFilter
            ? [{ configuration: { id: 5 }, status: state.pathFilter.status }]
            : [],
        };
      if (url.startsWith(`${prUrl}/iterations/2/changes?`))
        return {
          changeEntries: (state.pathFilter?.changed ?? []).map((path) => ({
            item: { path },
          })),
          nextSkip: 0,
          nextTop: 0,
        };
      if (url.includes("/statuses?") || url.includes("/labels?"))
        return { value: [] };
      if (url.includes("/iterations?"))
        return {
          value: [
            {
              id: 1,
              sourceRefCommit: { commitId: stale },
              author: { id: creator },
            },
            {
              id: 2,
              sourceRefCommit: { commitId: state.iterationHead },
              author: { id: creator },
            },
          ],
        };
      throw new Error(`unexpected ${url}`);
    });
  };
  const observeAdo = (
    transport: ReturnType<typeof ado>,
    extra: Partial<Parameters<typeof observeAdoPrReadiness>[0]> = {},
  ) =>
    observeAdoPrReadiness({
      transport,
      project: adoProject,
      signal: signal(),
      localValidation: validation(),
      authorizedApprovers: [reviewer.toUpperCase()],
      deadlineMs: 60_000,
      expectations: {
        headRevision: head,
        headRef: "work/one",
        baseRef: "main",
      },
      ...extra,
    });

  it("is ready with an allowlisted human vote bound to the head, read-only", async () => {
    const transport = ado(adoWorld());
    const record = await observeAdo(transport);
    expect(record).toMatchObject({
      provider: "ado",
      repository: "org/project/repo",
      state: "ready",
      headRevision: head,
      baseRef: "main",
      humanApproval: {
        state: "approved",
        approvals: [{ id: reviewer, commitId: head }],
      },
      requiredChecks: { state: "none" },
      approvalSubstitute: false,
      mergeAuthorized: false,
    });
    for (const [url] of transport.mock.calls)
      expect(url).not.toMatch(
        /\/reviewers\/|\/threads|autoComplete|completion|\/changes\?/,
      );
  });

  it("reads changes for a path-filtered required-reviewer policy", async () => {
    const pathFilter = {
      patterns: ["/src/*"],
      changed: ["/docs/a.md"],
      status: "notApplicable",
    };
    const transport = ado(adoWorld({ pathFilter }));
    expect((await observeAdo(transport)).state).toBe("ready");
    expect(
      transport.mock.calls.filter(([url]) =>
        url.includes("/iterations/2/changes?$compareTo=0&$top=2000"),
      ),
    ).toHaveLength(2);
    expect(
      (
        await observeAdo(
          ado(
            adoWorld({
              pathFilter: { ...pathFilter, changed: ["/src/a.ts"] },
              reviewers: [person(reviewer, 10), person(outsiderId, 0)],
            }),
          ),
        )
      ).state,
    ).toBe("pending");
    expect(
      (
        await observeAdo(
          ado(adoWorld({ pathFilter }), {
            between: (w) => void (w.pathFilter!.changed = ["/src/a.ts"]),
          }),
        )
      ).state,
    ).toBe("stale");
    expect(
      (await observeAdo(ado(adoWorld({ pathFilter }), { fail: "/changes?" })))
        .state,
    ).toBe("unknown");
  });

  it.each([
    [
      "an unlisted voter",
      adoWorld({ reviewers: [person(outsiderId, 10)] }),
      "pending",
    ],
    [
      "the PR creator",
      adoWorld({ reviewers: [person(creator, 10)] }),
      "pending",
    ],
    [
      "votes not reset on push",
      adoWorld({ resetOnSourcePush: false }),
      "unknown",
    ],
    [
      "a latest iteration off the head",
      adoWorld({ iterationHead: stale }),
      "unknown",
    ],
    [
      "a rejection",
      adoWorld({ reviewers: [person(reviewer, 10), person(outsiderId, -10)] }),
      "blocked",
    ],
    ["an abandoned PR", adoWorld({ status: "abandoned" }), "blocked"],
  ])("does not count %s", async (_, w, state) => {
    expect((await observeAdo(ado(w))).state).toBe(state);
  });

  it("is stale when a vote or push lands between reads or within one read", async () => {
    expect(
      (
        await observeAdo(
          ado(adoWorld(), {
            between: (w) => void (w.reviewers = [person(reviewer, 0)]),
          }),
        )
      ).state,
    ).toBe("stale");
    expect((await observeAdo(ado(adoWorld(), { hubHead: pushed }))).state).toBe(
      "stale",
    );
  });

  it("is unknown on an HTTP failure and on an expired deadline", async () => {
    expect(
      (await observeAdo(ado(adoWorld(), { fail: "/iterations?" }))).state,
    ).toBe("unknown");
    const late = await observeAdo(ado(adoWorld(), { hang: "/statuses?" }), {
      deadlineMs: 20,
    });
    expect(late.state).toBe("unknown");
    expect(late.reasons).toContain(adoReadinessDeadlineReason);
  });

  it("still throws on outer cancellation", async () => {
    const controller = new AbortController();
    const pending = observeAdo(ado(adoWorld(), { hang: "/statuses?" }), {
      signal: controller.signal,
    });
    controller.abort(new Error("stopped"));
    await expect(pending).rejects.toThrow("stopped");
  });
});

describe("code-owner review (individual owners)", () => {
  it.each([
    ["*", "a.txt", true],
    ["*", "x/y/z.go", true],
    ["*.js", "src/app.js", true],
    ["*.js", "app.jsx", false],
    ["/build/logs/", "build/logs/a.txt", true],
    ["/build/logs/", "build/logs/x/y.txt", true],
    ["/build/logs/", "src/build/logs/a.txt", false],
    ["/build/logs/", "build/logs", false],
    ["docs/*", "docs/getting-started.md", true],
    ["docs/*", "docs/build-app/troubleshooting.md", false],
    ["docs/*", "x/docs/a.md", false],
    ["apps/", "apps/a.ts", true],
    ["apps/", "x/apps/b/c.ts", true],
    ["/docs/", "docs/a/b.md", true],
    ["/docs/", "x/docs/y.md", false],
    ["**/logs", "logs/a", true],
    ["**/logs", "deeply/nested/logs/x", true],
    ["/apps/github", "apps/github/x.ts", true],
    ["/apps/github", "apps/githubx/y.ts", false],
    ["src/**/test.ts", "src/test.ts", true],
    ["src/**/test.ts", "src/a/b/test.ts", true],
  ])(
    "matches %s against %s as %s (GitHub doc semantics)",
    (pattern, path, expected) => {
      expect(codeOwnersPatternMatcher(pattern)!(path)).toBe(expected);
    },
  );

  it.each([
    "!foo",
    "[ab].js",
    "a?.js",
    "\\#x",
    "/",
    "/src/a.*b**",
    "**.*",
    "a**",
  ])("refuses unsupported pattern %s", (pattern) =>
    expect(codeOwnersPatternMatcher(pattern)).toBeNull(),
  );

  const classify = (
    codeowners: string | null,
    files: unknown,
    approvals = [{ login: "Maintainer" }],
    errors: unknown = { errors: [] },
  ) => classifyPrCodeOwnerApproval({ codeowners, errors, files, approvals });
  const file = (filename: string, previous_filename?: string) => ({
    filename,
    ...(previous_filename ? { previous_filename } : {}),
  });

  it("is satisfied only when every owned path has an owner approval; the last match wins", () => {
    const owners =
      "*  @global\n*.js @maintainer # inline comment\n/apps/github\n";
    expect(classify(owners, [file("src/app.js")]).state).toBe("satisfied");
    expect(classify(owners, [file("apps/github/x.md")]).state).toBe(
      "satisfied",
    );
    expect(classify(owners, [file("README.md")])).toEqual({
      state: "pending",
      reason: "code owner approval missing for 1 changed path(s)",
    });
    expect(classify(owners, [file("src/app.js")], []).state).toBe("pending");
    // Renames need the owners of both the old and new path.
    expect(classify(owners, [file("src/app.js", "README.md")]).state).toBe(
      "pending",
    );
  });

  it.each([
    ["no CODEOWNERS file", null, [file("a.js")], undefined],
    [
      "a reported CODEOWNERS error",
      "* @maintainer",
      [file("a.js")],
      { errors: [{ line: 1 }] },
    ],
    ["unavailable errors", "* @maintainer", [file("a.js")], null],
    ["unsupported syntax", "!a.js @maintainer", [file("a.js")], undefined],
    ["a team owner", "* @org/team", [file("a.js")], undefined],
    ["an email owner", "* owner@example.com", [file("a.js")], undefined],
    ["a truncated file list", "* @maintainer", null, undefined],
  ])("is unknown for %s", (_, owners, files, errors) => {
    expect(
      classify(
        owners,
        files,
        undefined,
        errors === undefined ? { errors: [] } : errors,
      ).state,
    ).toBe("unknown");
  });

  it("lets an individual owner on a team line satisfy the path", () => {
    expect(classify("* @org/team @maintainer", [file("a.js")]).state).toBe(
      "satisfied",
    );
  });

  const ownersWorld = (overrides: Partial<World> = {}) =>
    world({
      protection: {
        required_status_checks: { contexts: [], checks: [] },
        required_pull_request_reviews: {
          required_approving_review_count: 1,
          require_code_owner_reviews: true,
        },
      },
      codeowners: { CODEOWNERS: "* @maintainer\n" },
      files: [file("src/a.ts")],
      ...overrides,
    });

  it("is ready when an owner approves the head, reading CODEOWNERS at the base revision GET-only", async () => {
    const transport = github(ownersWorld());
    const record = await observe(transport);
    expect(record.state).toBe("ready");
    const urls = transport.mock.calls.map(([url]) => url);
    expect(urls).toContain(
      `/repos/org/repo/contents/CODEOWNERS?ref=${baseSha}`,
    );
    expect(urls).toContain(`/repos/org/repo/codeowners/errors?ref=${baseSha}`);
    expect(urls).toContain("/repos/org/repo/pulls/7/files?per_page=100&page=1");
  });

  it("uses .github before the root and docs locations", async () => {
    const record = await observe(
      github(
        ownersWorld({
          codeowners: {
            ".github/CODEOWNERS": "* @someone-else\n",
            CODEOWNERS: "* @maintainer\n",
          },
        }),
      ),
    );
    expect(record.state).toBe("pending");
    expect(record.reasons).toContain(
      "code owner approval missing for 1 changed path(s)",
    );
  });

  it("is unknown for a team-owned path and stale when the base moves between reads", async () => {
    const team = await observe(
      github(ownersWorld({ codeowners: { CODEOWNERS: "* @org/team\n" } })),
    );
    expect(team.state).toBe("unknown");
    expect(team.reasons).toContain(
      "a changed path is owned by a team or email code owner",
    );
    const moved = await observe(
      github(ownersWorld(), (w) => void (w.baseSha = "e".repeat(40))),
    );
    expect(moved.state).toBe("stale");
  });

  it("reads CODEOWNERS at the current base branch tip, not the PR base snapshot", async () => {
    const tip = "f".repeat(40);
    const transport = github(
      ownersWorld({
        baseSha: tip,
        codeowners: { CODEOWNERS: "* @maintainer\n/src/ @someone-else\n" },
      }),
    );
    const record = await observe(transport);
    expect(record.state).toBe("pending");
    expect(transport.mock.calls.map(([url]) => url)).toContain(
      `/repos/org/repo/contents/CODEOWNERS?ref=${tip}`,
    );
  });

  it("is unknown when the base branch tip is unobservable", async () => {
    const transport = github(ownersWorld());
    const inner = transport.getMockImplementation()!;
    transport.mockImplementation(async (url: string) => {
      if (url === "/repos/org/repo/branches/main") throw new Error("HTTP 500");
      return inner(url);
    });
    const record = await observe(transport);
    expect(record.state).toBe("unknown");
  });

  it("is unknown when more than 1000 changed files may exist", async () => {
    const record = await observe(
      github(
        ownersWorld({
          files: Array.from({ length: 1000 }, (_, i) => file(`f${i}.ts`)),
        }),
      ),
    );
    expect(record.state).toBe("unknown");
    expect(record.reasons).toContain("changed files unavailable or truncated");
  });
});
