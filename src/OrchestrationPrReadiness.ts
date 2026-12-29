import { z } from "zod";
import {
  adoHumanGatePrefix,
  adoMinimumReviewersPolicyType,
  adoRequiredReviewersPolicyType,
  createAdoOrchestrationHub,
  createGitHubOrchestrationHub,
  readGitHubBranchProtection,
  type GitHubUnprotectedTarget,
  type OrchestrationHubTransport,
} from "./MultiProjectHubs.js";
import {
  digest,
  evaluateOrchestrationChecks,
  humanStop,
  type OrchestrationHubEvidence,
  type OrchestrationProject,
} from "./MultiProjectProtocol.js";
import type { FailBeforeFixProof } from "./OrchestrationFailBeforeFix.js";

/**
 * Exact-head post-PR readiness (#35). A record is a timestamp-free observation
 * of one PR head, never approval, merge or completion authority. Only an
 * authorized human approval on the exact head satisfies the human gate; agent
 * evidence (#90 fail-before-fix proof, #92 reviewer model family) can only
 * block readiness, never satisfy or substitute for it.
 */
const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const line = z.string().min(1).max(300);

export const prReadinessStates = [
  "ready",
  "pending",
  "blocked",
  "unknown",
  "stale",
] as const;
export type PrReadinessState = (typeof prReadinessStates)[number];

export const prReadinessAgentEvidenceSchema = z.strictObject({
  kind: z.enum(["fail-before-fix", "reviewer-model-family"]),
  producer: z.string().min(1).max(100),
  revision: sha,
  digest: hash,
  outcome: z.string().min(1).max(100),
  line,
});
export type PrReadinessAgentEvidence = z.infer<
  typeof prReadinessAgentEvidenceSchema
>;

const adoId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const approvalSchema = z.strictObject({
  login: z.string().min(1),
  // GitHub user id, or an ADO identity GUID.
  id: z.union([z.number().int().positive(), adoId]),
  commitId: sha,
});

export const prReadinessRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    provider: z.enum(["github", "ado"]),
    repository: z.string().min(1),
    pullRequest: z.number().int().positive(),
    headRevision: sha.nullable(),
    baseRef: z.string().min(1).nullable(),
    observationDigest: hash.nullable(),
    state: z.enum(prReadinessStates),
    reasons: z.array(line).max(50),
    humanApproval: z.strictObject({
      state: z.enum(["approved", "pending", "changes-requested", "unknown"]),
      requiredCount: z.number().int().min(1),
      approvals: z.array(approvalSchema).max(100),
    }),
    requiredChecks: z.strictObject({
      state: z.enum(["passed", "none", "failed", "pending", "unknown"]),
      required: z.array(z.string().min(1)).max(200),
    }),
    remoteGateConflicts: z.array(z.string().min(1)).max(200),
    localValidation: z.strictObject({
      state: z.enum([
        "passed",
        "failed",
        "pending",
        "missing",
        "unknown",
        "stale",
      ]),
      revision: sha.nullable(),
      commandsDigest: z.string().min(1).nullable(),
      evaluatedScope: z.number().int().nonnegative(),
    }),
    agentEvidence: z.array(prReadinessAgentEvidenceSchema).max(20),
    // #91 informational risk tier; never read by any readiness decision.
    risk: z
      .strictObject({
        tier: z.enum(["low", "medium", "high"]),
        reason: line,
        headRevision: sha,
        targetRevision: sha,
        mergeBase: sha.nullable(),
      })
      .optional(),
    // Fixed authority markers: readiness never approves, merges or closes.
    approvalSubstitute: z.literal(false),
    mergeAuthorized: z.literal(false),
  })
  .superRefine((value, context) => {
    if (value.risk && value.risk.headRevision !== value.headRevision)
      context.addIssue({
        code: "custom",
        message: "Risk evidence is not bound to the observed head",
      });
    const contradictory =
      value.state === "ready" &&
      (value.headRevision === null ||
        value.observationDigest === null ||
        value.humanApproval.state !== "approved" ||
        value.humanApproval.approvals.length <
          value.humanApproval.requiredCount ||
        new Set(
          value.humanApproval.approvals.map((approval) =>
            String(approval.id).toLowerCase(),
          ),
        ).size !== value.humanApproval.approvals.length ||
        value.humanApproval.approvals.some(
          (approval) => approval.commitId !== value.headRevision,
        ) ||
        !["passed", "none"].includes(value.requiredChecks.state) ||
        value.remoteGateConflicts.length > 0 ||
        value.localValidation.state !== "passed" ||
        value.localValidation.revision !== value.headRevision ||
        value.agentEvidence.some(
          (evidence) => evidence.revision !== value.headRevision,
        ));
    if (contradictory)
      context.addIssue({
        code: "custom",
        message: "Ready readiness lacks exact-head human and local evidence",
      });
  });
export type PrReadinessRecord = z.infer<typeof prReadinessRecordSchema>;

const reviewSchema = z.object({
  id: z.number().int().positive(),
  state: z.string(),
  commit_id: z.string().nullable().optional(),
  submitted_at: z.string().nullable().optional(),
  user: z
    .object({
      login: z.string().min(1),
      id: z.number().int().positive(),
      type: z.string(),
    })
    .nullable(),
});
type Review = z.infer<typeof reviewSchema>;
export type PrReviewerAuthorization = "authorized" | "unauthorized" | "unknown";

const decisive = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

/** Latest decisive review per reviewer id; COMMENTED never masks a decision. */
function latestDecisiveReviews(reviews: readonly Review[]) {
  const latest = new Map<number, Review>();
  for (const review of [...reviews].sort((a, b) => a.id - b.id))
    if (review.user && decisive.has(review.state))
      latest.set(review.user.id, review);
  return [...latest.values()];
}

/** Reviews that could count as a human approval, before authorization. */
export function prApprovalCandidates(
  reviews: unknown,
  context: { headRevision: string; authorId: number | string },
) {
  const parsed = z.array(reviewSchema).safeParse(reviews);
  if (!parsed.success) return null;
  return latestDecisiveReviews(parsed.data).filter(
    (review) =>
      review.state === "APPROVED" &&
      review.user!.type === "User" &&
      review.user!.id !== context.authorId &&
      review.commit_id === context.headRevision,
  );
}

/**
 * Human-only gate. Requires at least one approval even without a configured
 * repository review rule; bots, the author, stale or dismissed reviews and
 * unauthorized reviewers never count.
 */
export function classifyPrHumanApproval(input: {
  reviews: unknown;
  headRevision: string;
  authorId: number | string;
  configuredCount: number | null;
  authorization: Readonly<Record<number, PrReviewerAuthorization>>;
}): {
  state: PrReadinessRecord["humanApproval"]["state"];
  requiredCount: number;
  approvals: PrReadinessRecord["humanApproval"]["approvals"];
  reason?: string;
} {
  const requiredCount = Math.max(1, input.configuredCount ?? 1);
  const parsed = z.array(reviewSchema).safeParse(input.reviews);
  if (!parsed.success || input.configuredCount === null)
    return {
      state: "unknown",
      requiredCount,
      approvals: [],
      reason: !parsed.success
        ? "review evidence unavailable, malformed or truncated"
        : "review policy unknown",
    };
  const latest = latestDecisiveReviews(parsed.data);
  if (latest.some((review) => review.state === "CHANGES_REQUESTED"))
    return {
      state: "changes-requested",
      requiredCount,
      approvals: [],
      reason: "a reviewer currently requests changes",
    };
  const candidates = prApprovalCandidates(parsed.data, input)!;
  const approvals = candidates
    .filter((review) => input.authorization[review.user!.id] === "authorized")
    .map((review) => ({
      login: review.user!.login,
      id: review.user!.id,
      commitId: review.commit_id!,
    }));
  if (approvals.length >= requiredCount)
    return { state: "approved", requiredCount, approvals };
  const unresolved = candidates.filter(
    (review) =>
      (input.authorization[review.user!.id] ?? "unknown") === "unknown",
  ).length;
  if (approvals.length + unresolved >= requiredCount)
    return {
      state: "unknown",
      requiredCount,
      approvals,
      reason: "reviewer authorization unavailable",
    };
  return {
    state: "pending",
    requiredCount,
    approvals,
    reason: `authorized human approvals on head ${approvals.length}/${requiredCount}`,
  };
}

export type PrLastPushApproval = {
  state: "satisfied" | "pending" | "unknown";
  reason?: string;
};

const pushActivitySchema = z.object({
  after: z.string(),
  timestamp: z.string(),
  activity_type: z.string(),
  actor: z
    .object({ id: z.number().int().positive(), type: z.string() })
    .nullable(),
});

/**
 * GitHub "require approval of the most recent reviewable push". The latest
 * push to the head ref must land exactly on the head, and an authorized human
 * approval at that head must come from someone other than the pusher. Any
 * gap in the push evidence is unknown, never satisfied.
 */
const reviewablePushes = new Set(["push", "force_push", "branch_creation"]);

export function classifyPrLastPushApproval(input: {
  activity: unknown;
  headRevision: string;
  approvals: readonly {
    id: number | string;
    commitId: string;
    submittedAt?: string | null;
  }[];
}): PrLastPushApproval {
  const parsed = z.array(pushActivitySchema).safeParse(input.activity);
  const latest = parsed.success ? parsed.data[0] : undefined;
  if (
    !latest ||
    !reviewablePushes.has(latest.activity_type) ||
    latest.after !== input.headRevision ||
    !latest.actor
  )
    return {
      state: "unknown",
      reason: "latest push to the head is unobservable or not at the head",
    };
  const pusher = latest.actor.id;
  const pushedAt = Date.parse(latest.timestamp);
  const candidates = input.approvals.filter(
    (approval) =>
      approval.id !== pusher && approval.commitId === input.headRevision,
  );
  // An approval of the same SHA from before the push (A->B->A) does not count.
  const after = (approval: (typeof candidates)[number]) =>
    Date.parse(approval.submittedAt ?? "") > pushedAt;
  if (
    Number.isNaN(pushedAt) ||
    (!candidates.some(after) &&
      candidates.some((approval) =>
        Number.isNaN(Date.parse(approval.submittedAt ?? "")),
      ))
  )
    return {
      state: "unknown",
      reason: "latest push or approval time is unobservable",
    };
  return candidates.some(after)
    ? { state: "satisfied" }
    : {
        state: "pending",
        reason: "latest push needs approval from someone other than the pusher",
      };
}

/** Hub policies readiness evaluates itself rather than reporting unknown. */
const readinessEvaluatesPolicy = (
  provider: PrReadinessRecord["provider"],
  name: string,
) =>
  provider === "ado"
    ? name.startsWith(adoHumanGatePrefix)
    : name === "last-push-approval" || name === "code-owner-review";

export type PrCodeOwnerApproval = {
  state: "satisfied" | "pending" | "unknown";
  reason?: string;
};

const escapeRegex = (text: string) => text.replace(/[.+^${}()|]/g, "\\$&");

/**
 * Translates one CODEOWNERS pattern (gitignore-like, per GitHub docs) to a
 * matcher, or null for syntax this host does not evaluate. A pattern with a
 * leading or inner slash is root-relative; otherwise it matches at any depth.
 * A trailing slash matches only a directory's contents. A final segment
 * without wildcards also matches its descendants; `docs/*` does not.
 */
export function codeOwnersPatternMatcher(
  pattern: string,
): ((path: string) => boolean) | null {
  if (!pattern || /[!\[\]\\?]/.test(pattern)) return null;
  const directory = pattern.endsWith("/");
  let body = directory ? pattern.slice(0, -1) : pattern;
  if (!body || body === "/") return null;
  const anchored = body.startsWith("/") || body.includes("/");
  body = body.replace(/^\//, "");
  if (body.split("/").some((segment) => segment === "")) return null;
  const segments = body.split("/");
  const last = segments[segments.length - 1]!;
  let regex = "";
  for (const [index, segment] of segments.entries()) {
    const final = index === segments.length - 1;
    if (segment === "**") {
      regex += final ? ".*" : "(?:.*/)?";
      continue;
    }
    // `**` mixed into a segment has gitignore-specific meaning; not evaluated.
    if (segment.includes("**")) return null;
    regex += escapeRegex(segment).replaceAll("*", "[^/]*");
    if (!final) regex += "/";
  }
  const suffix = directory ? "/.+" : last.includes("*") ? "" : "(?:/.+)?";
  const compiled = new RegExp(
    `^${anchored ? "" : "(?:.*/)?"}${regex}${suffix}$`,
  );
  return (path) => compiled.test(path);
}

/**
 * Translates one ADO policy path filter to a matcher, or null for syntax this
 * host does not evaluate. ADO documents absolute paths, `*` wildcards and `;`
 * lists but not exact semantics, so this deliberately over-matches: `*` crosses
 * `/`, case is ignored, a pattern without a leading slash matches at any depth
 * and every pattern covers its descendants. Over-matching only makes a policy
 * apply. Exclusions (`!`) have undocumented ordering and are not evaluated.
 */
export function adoPathFilterMatcher(
  pattern: string,
): ((path: string) => boolean) | null {
  const text = pattern.trim();
  if (!text || /[!\[\]\\?]/.test(text)) return null;
  const anchored = text.startsWith("/");
  const body = text.replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
  const regex = escapeRegex(body).replaceAll("*", ".*");
  const compiled = new RegExp(
    `^/${anchored ? "" : "(?:.*/)?"}${regex}${body ? "(?:/.*)?" : ".*"}$`,
  );
  return (path) =>
    compiled.test((path.startsWith("/") ? path : `/${path}`).toLowerCase());
}

const adoChangesSchema = z.object({
  changeEntries: z.array(
    z.object({
      item: z.object({ path: z.string().min(1) }),
      originalPath: z.string().min(1).optional(),
      sourceServerItem: z.string().min(1).optional(),
    }),
  ),
  nextSkip: z.number().optional(),
  nextTop: z.number().optional(),
});
const adoChangesPageSize = 2_000;
const adoEvaluationSchema = z.object({
  configuration: z.object({
    id: z.number().int(),
    revision: z.number().int().optional(),
  }),
  status: z.string(),
});

/** Changed paths (renames under both names), or null if incomplete. */
function adoChangedPaths(value: unknown): string[] | null {
  const changes = adoChangesSchema.safeParse(value);
  if (
    !changes.success ||
    changes.data.changeEntries.length >= adoChangesPageSize ||
    (changes.data.nextSkip ?? 0) !== 0 ||
    (changes.data.nextTop ?? 0) !== 0
  )
    return null;
  return changes.data.changeEntries.flatMap((entry) =>
    [entry.item.path, entry.originalPath, entry.sourceServerItem].filter(
      (path): path is string => path !== undefined,
    ),
  );
}

/** Non-empty ADO path filters of a policy, split on `;`. */
function adoPolicyPathFilters(settings: Record<string, unknown>) {
  const patterns = settings.filenamePatterns;
  if (patterns === undefined) return [];
  const list = z.array(z.string()).safeParse(patterns);
  if (!list.success) return null;
  return list.data.flatMap((entry) => entry.split(";")).filter((p) => p.trim());
}

const codeOwnersErrorsSchema = z.object({ errors: z.array(z.unknown()) });
const prFileSchema = z.object({
  filename: z.string().min(1),
  previous_filename: z.string().min(1).optional(),
});

/**
 * GitHub "require review from code owners" for individual owners. Every
 * changed path (renames under both names) whose deciding CODEOWNERS line has
 * owners needs a counted approval from one of those users. Team or email
 * owners, unsupported syntax, reported CODEOWNERS errors and incomplete file
 * lists are unknown, never satisfied.
 */
export function classifyPrCodeOwnerApproval(input: {
  codeowners: string | null;
  errors: unknown;
  files: unknown;
  approvals: readonly { login: string }[];
}): PrCodeOwnerApproval {
  const unknown = (reason: string) => ({ state: "unknown" as const, reason });
  if (input.codeowners === null)
    return unknown("CODEOWNERS file unavailable on the base revision");
  const errors = codeOwnersErrorsSchema.safeParse(input.errors);
  if (!errors.success || errors.data.errors.length)
    return unknown("CODEOWNERS errors unavailable or reported");
  const rules: {
    match: (path: string) => boolean;
    users: string[];
    unresolved: boolean;
  }[] = [];
  for (const raw of input.codeowners.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const tokens = line.split(/\s+/);
    const comment = tokens.findIndex((token) => token.startsWith("#"));
    const [pattern, ...owners] =
      comment === -1 ? tokens : tokens.slice(0, comment);
    const match = codeOwnersPatternMatcher(pattern!);
    if (!match) return unknown("CODEOWNERS pattern syntax not evaluated");
    const users: string[] = [];
    let unresolved = false;
    for (const owner of owners)
      if (/^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner))
        users.push(owner.slice(1).toLowerCase());
      // Teams need org membership reads; emails need a private mapping.
      else if (/^@[^/\s]+\/[^/\s]+$/.test(owner) || owner.includes("@"))
        unresolved = true;
      else return unknown("CODEOWNERS owner syntax not evaluated");
    rules.push({ match, users, unresolved });
  }
  const files = z.array(prFileSchema).safeParse(input.files);
  if (!files.success) return unknown("changed files unavailable or truncated");
  const approved = new Set(
    input.approvals.map((approval) => approval.login.toLowerCase()),
  );
  let uncovered = 0;
  let unresolved = false;
  const paths = new Set(
    files.data.flatMap((file) =>
      file.previous_filename
        ? [file.filename, file.previous_filename]
        : [file.filename],
    ),
  );
  for (const path of paths) {
    // The last matching line decides ownership.
    const rule = [...rules]
      .reverse()
      .find((candidate) => candidate.match(path));
    if (!rule || (!rule.users.length && !rule.unresolved)) continue;
    if (rule.users.some((user) => approved.has(user))) continue;
    if (rule.unresolved) unresolved = true;
    else uncovered++;
  }
  if (unresolved)
    return unknown("a changed path is owned by a team or email code owner");
  return uncovered
    ? {
        state: "pending",
        reason: `code owner approval missing for ${uncovered} changed path(s)`,
      }
    : { state: "satisfied" };
}

const adoReviewerSchema = z.object({
  id: adoId,
  vote: z.union([
    z.literal(10),
    z.literal(5),
    z.literal(0),
    z.literal(-5),
    z.literal(-10),
  ]),
  displayName: z.string().optional(),
  uniqueName: z.string().optional(),
  descriptor: z.string().optional(),
  isContainer: z.boolean().optional(),
  isRequired: z.boolean().optional(),
  hasDeclined: z.boolean().optional(),
});
const adoPullRequestSchema = z.object({
  status: z.string(),
  createdBy: z.object({ id: adoId }),
  lastMergeSourceCommit: z.object({ commitId: z.string() }),
  reviewers: z.array(adoReviewerSchema).max(1_000).default([]),
});
const adoIterationSchema = z.object({
  sourceRefCommit: z.object({ commitId: z.string() }),
  author: z.object({ id: adoId }).nullable().optional(),
});
const adoPolicySchema = z.object({
  id: z.number().int(),
  revision: z.number().int().optional(),
  isEnabled: z.boolean(),
  isBlocking: z.boolean(),
  type: z.object({ id: z.string() }),
  settings: z.record(z.string(), z.unknown()).default({}),
});
// Only user identities can approve; service, build and group identities never count.
const adoUserDescriptor = /^(aad|msa)\./;

/**
 * ADO human gate. Votes carry no commit, so they bind to the head only when
 * every blocking minimum-reviewer policy resets votes on push and the latest
 * iteration is the head. "Require a vote on the last iteration" guarantees one
 * fresh approval, not that every counted vote is fresh, so it does not bind.
 * Group, creator, service, declined, unauthorized and blocked-pusher votes
 * never count; any gap in the evidence is unknown.
 */
export function classifyAdoPrHumanApproval(input: {
  pullRequest: unknown;
  latestIteration: unknown;
  policies: unknown;
  headRevision: string;
  authorization: Readonly<Record<string, PrReviewerAuthorization>>;
  /** Latest-iteration changes; read only when a policy has path filters. */
  changes?: unknown;
  evaluations?: unknown;
}): ReturnType<typeof classifyPrHumanApproval> {
  const unknown = (reason: string, requiredCount = 1) => ({
    state: "unknown" as const,
    requiredCount,
    approvals: [],
    reason,
  });
  const pr = adoPullRequestSchema.safeParse(input.pullRequest);
  const iteration = adoIterationSchema.safeParse(input.latestIteration);
  const policies = z.array(adoPolicySchema).safeParse(input.policies);
  if (!pr.success || !iteration.success || !policies.success)
    return unknown("ADO review evidence unavailable or malformed");
  if (
    pr.data.lastMergeSourceCommit.commitId !== input.headRevision ||
    iteration.data.sourceRefCommit.commitId !== input.headRevision
  )
    return unknown("ADO latest iteration is not the head");
  const blocking = policies.data.filter((p) => p.isEnabled && p.isBlocking);
  const minimum = blocking.filter(
    (p) => p.type.id === adoMinimumReviewersPolicyType,
  );
  const counts = minimum.map((p) => p.settings.minimumApproverCount ?? 1);
  if (counts.some((c) => !Number.isSafeInteger(c) || (c as number) < 1))
    return unknown("ADO minimum reviewer count unknown");
  const requiredCount = Math.max(1, ...(counts as number[]));
  if (
    !minimum.length ||
    minimum.some((p) => p.settings.resetOnSourcePush !== true)
  )
    return unknown(
      "ADO votes are not reset on push, so not bound to the head",
      requiredCount,
    );
  const blockPusher = minimum.some(
    (p) => p.settings.blockLastPusherVote === true,
  );
  const pusher = iteration.data.author?.id?.toLowerCase();
  if (blockPusher && !pusher)
    return unknown("ADO last pusher unobservable", requiredCount);

  const ids = pr.data.reviewers.map((r) => r.id.toLowerCase());
  // One identity listed twice must never count as two approvals.
  if (new Set(ids).size !== ids.length)
    return unknown("ADO reviewer listed more than once", requiredCount);
  const people = pr.data.reviewers.filter((r) => r.isContainer !== true);
  if (people.some((r) => r.vote < 0))
    return {
      state: "changes-requested",
      requiredCount,
      approvals: [],
      reason: "an ADO reviewer rejected or is waiting for the author",
    };
  const requiredIds: string[] = [];
  for (const policy of blocking.filter(
    (p) => p.type.id === adoRequiredReviewersPolicyType,
  )) {
    const ids = z.array(adoId).safeParse(policy.settings.requiredReviewerIds);
    const filters = adoPolicyPathFilters(policy.settings);
    const matchers = filters?.map(adoPathFilterMatcher);
    if (!ids.success || !matchers || matchers.some((m) => !m))
      return unknown(
        "ADO required-reviewer policy not evaluable",
        requiredCount,
      );
    if (matchers.length) {
      const paths = adoChangedPaths(input.changes);
      if (!paths)
        return unknown(
          "ADO changed paths unavailable or truncated",
          requiredCount,
        );
      const applies = paths.some((path) => matchers.some((m) => m!(path)));
      if (!applies) {
        // Not applicable only when ADO agrees; the evaluation alone never decides.
        const evaluations = z
          .array(adoEvaluationSchema)
          .safeParse(input.evaluations);
        const matches = evaluations.success
          ? evaluations.data.filter((e) => e.configuration.id === policy.id)
          : [];
        if (
          matches.length !== 1 ||
          matches[0]!.status !== "notApplicable" ||
          (policy.revision !== undefined &&
            matches[0]!.configuration.revision !== policy.revision)
        )
          return unknown(
            "ADO path-filtered policy applicability unconfirmed",
            requiredCount,
          );
        continue;
      }
    }
    requiredIds.push(...ids.data.map((id) => id.toLowerCase()));
  }
  const creator = pr.data.createdBy.id.toLowerCase();
  const candidates = people.filter(
    (r) =>
      r.vote >= 5 &&
      r.id.toLowerCase() !== creator &&
      r.hasDeclined !== true &&
      adoUserDescriptor.test(r.descriptor ?? "") &&
      !(blockPusher && r.id.toLowerCase() === pusher),
  );
  for (const id of requiredIds) {
    const reviewer = pr.data.reviewers.find((r) => r.id.toLowerCase() === id);
    // A required group cannot be resolved to its members here.
    if (!reviewer || reviewer.isContainer === true)
      return unknown("ADO required reviewer unresolved", requiredCount);
  }
  const authorized = candidates.filter(
    (r) => input.authorization[r.id.toLowerCase()] === "authorized",
  );
  const approvals = authorized.map((r) => ({
    login: r.uniqueName || r.displayName || r.id,
    id: r.id.toLowerCase(),
    commitId: input.headRevision,
  }));
  const missingRequired = requiredIds.filter(
    (id) => !authorized.some((r) => r.id.toLowerCase() === id),
  );
  if (approvals.length >= requiredCount && !missingRequired.length)
    return { state: "approved", requiredCount, approvals };
  const unresolved = candidates.filter(
    (r) => (input.authorization[r.id.toLowerCase()] ?? "unknown") === "unknown",
  );
  if (
    approvals.length + unresolved.length >= requiredCount &&
    missingRequired.every((id) =>
      unresolved.some((r) => r.id.toLowerCase() === id),
    )
  )
    return {
      state: "unknown",
      requiredCount,
      approvals,
      reason: "ADO reviewer authorization unavailable",
    };
  return {
    state: "pending",
    requiredCount,
    approvals,
    reason: missingRequired.length
      ? "ADO required reviewer has not approved"
      : `authorized human approvals on head ${approvals.length}/${requiredCount}`,
  };
}

const localValidationSchema = z.object({
  revision: z.string(),
  commandsDigest: z.string().min(1),
  state: z.enum(["reserved", "passed", "failed", "unknown"]),
  evaluatedScope: z.number().int().nonnegative(),
  checks: z.array(
    z.object({
      state: z.enum(["passed", "failed", "unknown"]),
      evaluatedScope: z.number().int().nonnegative(),
    }),
  ),
});

function assessLocalValidation(
  value: unknown,
  headRevision: string | null,
): PrReadinessRecord["localValidation"] {
  if (value === undefined || value === null)
    return {
      state: "missing",
      revision: null,
      commandsDigest: null,
      evaluatedScope: 0,
    };
  const parsed = localValidationSchema.safeParse(value);
  if (!parsed.success || !sha.safeParse(parsed.data.revision).success)
    return {
      state: "unknown",
      revision: null,
      commandsDigest: null,
      evaluatedScope: 0,
    };
  const record = parsed.data;
  const base = {
    revision: record.revision,
    commandsDigest: record.commandsDigest,
    evaluatedScope: record.evaluatedScope,
  };
  if (headRevision === null) return { state: "unknown", ...base };
  if (record.revision !== headRevision) return { state: "stale", ...base };
  if (record.state === "reserved") return { state: "pending", ...base };
  if (record.state === "failed") return { state: "failed", ...base };
  const coherent =
    record.state === "passed" &&
    record.evaluatedScope > 0 &&
    record.checks.length > 0 &&
    record.checks.every((check) => check.state === "passed") &&
    record.checks.reduce((sum, check) => sum + check.evaluatedScope, 0) ===
      record.evaluatedScope;
  return { state: coherent ? "passed" : "unknown", ...base };
}

export interface PrReadinessExpectations {
  /** Host-known pushed head; a different PR head makes readiness stale. */
  headRevision?: string;
  headRef?: string;
  baseRef?: string;
  /** Future opt-in policies (#92) may require a kind with accepted outcomes. */
  requiredAgentEvidence?: readonly {
    kind: PrReadinessAgentEvidence["kind"];
    accept: readonly string[];
  }[];
}

export interface PrReadinessInput {
  /** Defaults to `github`. */
  provider?: PrReadinessRecord["provider"];
  repository: string;
  pullRequest: number;
  pr: {
    state: string;
    merged: boolean;
    headRevision: string;
    headRef: string;
    baseRef: string;
    authorId: number | string;
  } | null;
  checks: OrchestrationHubEvidence | null;
  humanApproval: ReturnType<typeof classifyPrHumanApproval>;
  /** Required when the hub names `last-push-approval` as an unknown policy. */
  lastPushApproval?: PrLastPushApproval;
  /** Required when the hub names `code-owner-review` as an unknown policy. */
  codeOwnerApproval?: PrCodeOwnerApproval;
  localValidation: unknown;
  agentEvidence?: readonly unknown[];
  expectations?: PrReadinessExpectations;
  observationDigest: string | null;
  observationChanged?: boolean;
}

const sanitize = (text: string) =>
  text
    .replace(/[\r\n\t]+/g, " ")
    .replaceAll("@", "@\u200b")
    .slice(0, 300);

/** Pure evaluator. Precedence: stale, blocked, unknown, pending, ready. */
export function evaluatePrReadiness(
  input: PrReadinessInput,
): PrReadinessRecord {
  const provider = input.provider ?? "github";
  const reasons = {
    stale: [],
    blocked: [],
    unknown: [],
    pending: [],
  } as Record<Exclude<PrReadinessState, "ready">, string[]>;
  const pr = input.pr;
  const head =
    pr && sha.safeParse(pr.headRevision).success ? pr.headRevision : null;
  if (!pr || !head) reasons.unknown.push("pull request head unobservable");
  else {
    if (pr.state !== "open" || pr.merged)
      reasons.blocked.push("pull request is closed or merged");
    const expected = input.expectations;
    if (expected?.headRevision && expected.headRevision !== head)
      reasons.stale.push(
        "pull request head differs from the expected revision",
      );
    if (
      (expected?.headRef && expected.headRef !== pr.headRef) ||
      (expected?.baseRef && expected.baseRef !== pr.baseRef)
    )
      reasons.unknown.push("pull request branch binding differs");
  }
  if (input.observationChanged)
    reasons.stale.push("pull request evidence changed between reads");

  const human = input.humanApproval;
  if (human.state === "changes-requested")
    reasons.blocked.push(human.reason ?? "changes requested");
  else if (human.state === "unknown")
    reasons.unknown.push(human.reason ?? "human approval unknown");
  else if (human.state === "pending")
    reasons.pending.push(human.reason ?? "human approval pending");

  let checksState: PrReadinessRecord["requiredChecks"]["state"] = "unknown";
  let required: string[] = [];
  let conflicts: string[] = [];
  const hub = input.checks;
  const unknownPolicies = hub?.policiesKnown
    ? []
    : (hub?.unknownPolicies ?? []);
  const unevaluated = unknownPolicies.filter(
    (name) => !readinessEvaluatesPolicy(provider, name),
  );
  if (
    !hub ||
    (!hub.policiesKnown && !unknownPolicies.length) ||
    !head ||
    hub.revision !== head
  )
    reasons.unknown.push(
      hub?.diagnostic
        ? `required checks unknown: ${hub.diagnostic}`
        : "required checks or repository policy unknown",
    );
  else if (unevaluated.length)
    reasons.unknown.push(
      `repository policy not evaluated: ${unevaluated.join(", ")}`,
    );
  else {
    if (unknownPolicies.includes("last-push-approval")) {
      const lastPush = input.lastPushApproval ?? {
        state: "unknown" as const,
        reason: "latest push approval not observed",
      };
      if (lastPush.state === "unknown")
        reasons.unknown.push(lastPush.reason ?? "latest push approval unknown");
      else if (lastPush.state === "pending")
        reasons.pending.push(lastPush.reason ?? "latest push approval pending");
    }
    if (unknownPolicies.includes("code-owner-review")) {
      const owners = input.codeOwnerApproval ?? {
        state: "unknown" as const,
        reason: "code owner approval not observed",
      };
      if (owners.state === "unknown")
        reasons.unknown.push(owners.reason ?? "code owner approval unknown");
      else if (owners.state === "pending")
        reasons.pending.push(owners.reason ?? "code owner approval pending");
    }
    if (humanStop(hub.labels))
      reasons.blocked.push("hub requires human intervention");
    // The human gate is evaluated above; never reuse the hub's weaker review count.
    const humanGateChecks = new Set(
      provider === "ado"
        ? unknownPolicies
            .filter((name) => name.startsWith(adoHumanGatePrefix))
            .map((name) => `policy:${name.slice(adoHumanGatePrefix.length)}`)
        : ["policy:reviews"],
    );
    required = hub.required.filter((name) => !humanGateChecks.has(name));
    if (!required.length) checksState = "none";
    else {
      const result = evaluateOrchestrationChecks(
        {
          ...hub,
          // Every named unknown policy was evaluated above.
          policiesKnown: true,
          required,
          checks: hub.checks.filter(
            (check) => !humanGateChecks.has(check.name),
          ),
        },
        head,
      );
      checksState = result.state;
      conflicts = required.filter(
        (name) =>
          hub.checks.find((check) => check.name === name)?.state !== "passed",
      );
      if (result.state === "failed")
        reasons.blocked.push("a required repository check failed");
      else if (result.state === "pending")
        reasons.pending.push("required repository checks pending");
      else if (result.state === "unknown")
        reasons.unknown.push("required repository checks missing or ambiguous");
    }
    if (conflicts.length)
      reasons.pending.push(
        `repository-required remote gates not passed: ${conflicts.join(", ")}`,
      );
  }

  const local = assessLocalValidation(input.localValidation, head);
  if (local.state === "stale")
    reasons.stale.push("local validation is for another revision");
  else if (local.state === "failed")
    reasons.blocked.push("local validation failed");
  else if (local.state === "unknown")
    reasons.unknown.push("local validation ambiguous");
  else if (local.state !== "passed")
    reasons.pending.push(`local validation ${local.state}`);

  const agentEvidence: PrReadinessAgentEvidence[] = [];
  for (const item of input.agentEvidence ?? []) {
    const parsed = prReadinessAgentEvidenceSchema.safeParse(item);
    if (!parsed.success) {
      reasons.unknown.push("malformed agent evidence");
      continue;
    }
    // A new head invalidates agent evidence; it is dropped, never carried forward.
    if (parsed.data.revision !== head) continue;
    agentEvidence.push(parsed.data);
  }
  for (const policy of input.expectations?.requiredAgentEvidence ?? []) {
    const current = agentEvidence.filter((item) => item.kind === policy.kind);
    if (!current.length)
      reasons.pending.push(`required ${policy.kind} evidence missing for head`);
    else if (current.some((item) => !policy.accept.includes(item.outcome)))
      reasons.blocked.push(`required ${policy.kind} evidence not accepted`);
  }

  const state: PrReadinessState = reasons.stale.length
    ? "stale"
    : reasons.blocked.length
      ? "blocked"
      : reasons.unknown.length
        ? "unknown"
        : reasons.pending.length
          ? "pending"
          : "ready";
  return prReadinessRecordSchema.parse({
    schemaVersion: 1,
    provider,
    repository: input.repository,
    pullRequest: input.pullRequest,
    headRevision: head,
    baseRef: pr?.baseRef || null,
    observationDigest: input.observationDigest,
    state,
    reasons: [
      ...reasons.stale,
      ...reasons.blocked,
      ...reasons.unknown,
      ...reasons.pending,
    ]
      .map(sanitize)
      .slice(0, 50),
    humanApproval: {
      state: human.state,
      requiredCount: human.requiredCount,
      approvals: human.approvals,
    },
    requiredChecks: { state: checksState, required },
    remoteGateConflicts: conflicts,
    localValidation: local,
    agentEvidence,
    approvalSubstitute: false,
    mergeAuthorized: false,
  });
}

/** Any new PR head invalidates a retained readiness record. */
export function isPrReadinessCurrent(record: unknown, headRevision: string) {
  const parsed = prReadinessRecordSchema.safeParse(record);
  return parsed.success && parsed.data.headRevision === headRevision;
}

/** One line per item for a future PR evidence comment; nothing is posted here. */
export function renderPrReadinessLines(record: PrReadinessRecord): string[] {
  const head = record.headRevision
    ? `\`${record.headRevision}\``
    : "(unknown head)";
  const lines = [
    `Readiness: ${record.state} at ${head}`,
    `Human approval (only merge gate): ${record.humanApproval.state}, ${record.humanApproval.approvals.length}/${record.humanApproval.requiredCount} authorized on head`,
    `Required repository checks: ${record.requiredChecks.state}${record.remoteGateConflicts.length ? `; remote gates not passed: ${record.remoteGateConflicts.join(", ")}` : ""}`,
    `Local validation: ${record.localValidation.state}`,
    ...record.agentEvidence.map(
      (item) => `${item.line} (evidence, not approval)`,
    ),
    ...(record.risk
      ? [
          `Risk tier: ${record.risk.tier} (${record.risk.reason}; base \`${record.risk.targetRevision}\`; evidence only, never approval)`,
        ]
      : []),
    ...record.reasons.map((reason) => `Reason: ${reason}`),
  ];
  return lines.map(sanitize);
}

/** #90 adapter: a proof is attached only for its own head revision. */
export function failBeforeFixReadinessEvidence(
  proof: FailBeforeFixProof,
): PrReadinessAgentEvidence {
  return prReadinessAgentEvidenceSchema.parse({
    kind: "fail-before-fix",
    producer: "host-fail-before-fix",
    revision: proof.headRevision,
    digest: digest(proof),
    outcome: proof.outcome,
    line: sanitize(`Fail-before-fix: ${proof.outcome} (${proof.reason})`),
  });
}

/** #92 adapter: the relationship is host telemetry for one exact revision. */
export function reviewerModelFamilyReadinessEvidence(input: {
  revision: string;
  relationship: "same-family" | "different-family" | "unknown";
  evidenceDigest: string;
}): PrReadinessAgentEvidence {
  return prReadinessAgentEvidenceSchema.parse({
    kind: "reviewer-model-family",
    producer: "host-copilot-usage",
    revision: input.revision,
    digest: input.evidenceDigest,
    outcome: input.relationship,
    line: `Reviewer/implementer model family: ${input.relationship}`,
  });
}

const object = z.record(z.string(), z.unknown());
const obj = (value: unknown) => object.parse(value);
const rows = (value: unknown) => z.array(object).parse(value);

async function readReviewRequirement(
  transport: OrchestrationHubTransport,
  repository: string,
  target: string,
  signal: AbortSignal,
  unprotectedTarget?: GitHubUnprotectedTarget,
): Promise<number | null> {
  try {
    const [{ protection, verifiedUnprotected }, rules] = await Promise.all([
      readGitHubBranchProtection(
        transport,
        repository,
        target,
        signal,
        unprotectedTarget,
      ),
      transport(
        `/repos/${repository}/rules/branches/${encodeURIComponent(target)}`,
        signal,
      ),
    ]);
    if (verifiedUnprotected && rows(rules).length) return null;
    const policy = protection.required_pull_request_reviews;
    const counts = [
      policy ? Number(obj(policy).required_approving_review_count ?? 0) : 0,
      ...rows(rules)
        .filter((rule) => rule.type === "pull_request")
        .map((rule) =>
          Number(obj(rule.parameters).required_approving_review_count ?? 0),
        ),
    ];
    return counts.every((count) => Number.isSafeInteger(count) && count >= 0)
      ? Math.max(...counts)
      : null;
  } catch {
    return null;
  }
}

const notFound = (error: unknown) =>
  error instanceof Error && /\b404\b/.test(error.message);
const codeOwnerFileLimit = 3 * 1024 * 1024;
const codeOwnerFilePages = 10;

/** GET-only code-owner evidence at the exact base revision; gaps stay null. */
async function readCodeOwnerEvidence(
  transport: OrchestrationHubTransport,
  base: string,
  number: number,
  baseRevision: string,
  signal: AbortSignal,
) {
  let codeowners: string | null = null;
  // GitHub uses the first of .github/, root and docs/ on the base branch.
  for (const location of [
    ".github/CODEOWNERS",
    "CODEOWNERS",
    "docs/CODEOWNERS",
  ]) {
    try {
      const file = z
        .object({
          type: z.literal("file"),
          encoding: z.literal("base64"),
          size: z
            .number()
            .int()
            .nonnegative()
            .max(codeOwnerFileLimit - 1),
          content: z.string(),
        })
        .safeParse(
          await transport(
            `${base}/contents/${location}?ref=${baseRevision}`,
            signal,
          ),
        );
      if (file.success)
        codeowners = Buffer.from(file.data.content, "base64").toString("utf8");
      break;
    } catch (error) {
      if (!notFound(error)) break;
    }
  }
  let errors: unknown = null;
  try {
    errors = await transport(
      `${base}/codeowners/errors?ref=${baseRevision}`,
      signal,
    );
  } catch {
    errors = null;
  }
  let files: unknown[] | null = [];
  try {
    for (let page = 1; ; page++) {
      const value = await transport(
        `${base}/pulls/${number}/files?per_page=100&page=${page}`,
        signal,
      );
      if (!Array.isArray(value)) {
        files = null;
        break;
      }
      files.push(...value);
      if (value.length < 100) break;
      // Refuse a possibly truncated list rather than judge a subset.
      if (page === codeOwnerFilePages) {
        files = null;
        break;
      }
    }
  } catch {
    files = null;
  }
  return { codeowners, errors, files };
}

async function readOnce(
  transport: OrchestrationHubTransport,
  project: OrchestrationProject,
  signal: AbortSignal,
  unprotectedTarget?: GitHubUnprotectedTarget,
) {
  if (project.hub.kind !== "github" || !project.hub.pullRequest)
    throw new Error("GitHub PR binding required");
  const base = `/repos/${project.hub.repository}`;
  const number = project.hub.pullRequest;
  let pr: PrReadinessInput["pr"] = null;
  let headRepository: string | undefined;
  let baseRevision: string | null = null;
  try {
    const raw = obj(await transport(`${base}/pulls/${number}`, signal));
    const head = obj(raw.head);
    const repo = z.object({ full_name: z.string() }).safeParse(head.repo);
    headRepository = repo.data?.full_name;
    pr = {
      state: z.string().parse(raw.state),
      merged: raw.merged === true,
      headRevision: z.string().parse(head.sha),
      headRef: z.string().parse(head.ref),
      baseRef: z.string().parse(obj(raw.base).ref),
      authorId: z.number().int().positive().parse(obj(raw.user).id),
    };
  } catch {
    pr = null;
  }
  const binding = pr
    ? { sourceBranch: pr.headRef, targetBranch: pr.baseRef }
    : undefined;
  const checks = pr
    ? await createGitHubOrchestrationHub(
        async (url, signal) => {
          const expectedRepository = headRepository;
          if (url === `${base}/pulls/${number}`) headRepository = undefined;
          const value = await transport(url, signal);
          if (url === `${base}/pulls/${number}`) {
            const raw = object.safeParse(value).data;
            const head = object.safeParse(raw?.head).data;
            const repository = object.safeParse(head?.repo).data;
            const target = object.safeParse(raw?.base).data;
            if (
              raw?.state === "open" &&
              raw.merged === false &&
              head?.sha === pr?.headRevision &&
              head?.ref === pr?.headRef &&
              repository?.full_name === expectedRepository &&
              target?.ref === pr?.baseRef
            )
              headRepository = expectedRepository;
          }
          return value;
        },
        { unprotectedTarget },
      )(project, signal, binding)
    : null;
  let reviews: unknown = null;
  if (pr)
    try {
      const value = await transport(
        `${base}/pulls/${number}/reviews?per_page=100`,
        signal,
      );
      // Refuse a possibly truncated page rather than select a convenient subset.
      reviews = Array.isArray(value) && value.length < 100 ? value : null;
    } catch {
      reviews = null;
    }
  const configuredCount = pr
    ? await readReviewRequirement(
        transport,
        project.hub.repository,
        pr.baseRef,
        signal,
        unprotectedTarget,
      )
    : null;
  const authorization: Record<number, PrReviewerAuthorization> = {};
  for (const review of (pr &&
    prApprovalCandidates(reviews, {
      headRevision: pr.headRevision,
      authorId: pr.authorId,
    })) ??
    []) {
    const user = review.user!;
    try {
      const value = obj(
        await transport(
          `${base}/collaborators/${encodeURIComponent(user.login)}/permission`,
          signal,
        ),
      );
      const role = value.role_name ?? value.permission;
      // Bind the permission to the reviewer id, not a renameable login.
      authorization[user.id] =
        obj(value.user).id !== user.id
          ? "unknown"
          : ["admin", "maintain", "write"].includes(String(role))
            ? "authorized"
            : "unauthorized";
    } catch {
      authorization[user.id] = "unknown";
    }
  }
  const humanApproval = pr
    ? classifyPrHumanApproval({
        reviews,
        headRevision: pr.headRevision,
        authorId: pr.authorId,
        configuredCount,
        authorization,
      })
    : {
        state: "unknown" as const,
        requiredCount: 1,
        approvals: [],
        reason: "pull request unobservable",
      };
  let pushActivity: unknown = null;
  if (
    pr &&
    headRepository &&
    checks?.unknownPolicies?.includes("last-push-approval")
  )
    try {
      pushActivity = await transport(
        `/repos/${headRepository}/activity?ref=${encodeURIComponent(`refs/heads/${pr.headRef}`)}&direction=desc&per_page=1`,
        signal,
      );
    } catch {
      pushActivity = null;
    }
  const lastPushApproval = pr
    ? classifyPrLastPushApproval({
        activity: pushActivity,
        headRevision: pr.headRevision,
        approvals: humanApproval.approvals.map((approval) => ({
          ...approval,
          submittedAt: latestDecisiveReviews(
            z.array(reviewSchema).parse(reviews),
          ).find((review) => review.user?.id === approval.id)?.submitted_at,
        })),
      })
    : undefined;
  const owners = {
    codeowners: null as string | null,
    errors: null as unknown,
    files: null as unknown,
  };
  if (pr && checks?.unknownPolicies?.includes("code-owner-review")) {
    // GitHub applies CODEOWNERS from the base branch tip, not the PR's base snapshot.
    try {
      const branch = obj(
        await transport(
          `${base}/branches/${encodeURIComponent(pr.baseRef)}`,
          signal,
        ),
      );
      baseRevision = sha.safeParse(obj(branch.commit).sha).data ?? null;
    } catch {
      baseRevision = null;
    }
    if (baseRevision)
      Object.assign(
        owners,
        await readCodeOwnerEvidence(
          transport,
          base,
          number,
          baseRevision,
          signal,
        ),
      );
  }
  const codeOwnerApproval = pr
    ? classifyPrCodeOwnerApproval({
        ...owners,
        approvals: humanApproval.approvals,
      })
    : undefined;
  const fingerprint = digest({
    pr,
    checks,
    reviews,
    configuredCount,
    authorization,
    pushActivity,
    baseRevision,
    owners,
  });
  return {
    pr,
    headRepository,
    checks,
    humanApproval,
    lastPushApproval,
    codeOwnerApproval,
    fingerprint,
  };
}

/**
 * GET-only exact-head readiness observation. Reads all evidence twice and
 * reports `stale` when anything (push, closure, dismissal, check result or a
 * late review) changed between reads. Makes no merge, approval or close call.
 */
export interface PrReadinessEvidenceBinding {
  headRef: string;
  baseRef: string;
  headRepository: string;
}

export async function observeGitHubPrReadiness(options: {
  transport: OrchestrationHubTransport;
  project: OrchestrationProject;
  signal: AbortSignal;
  localValidation: unknown;
  agentEvidence?: readonly unknown[];
  reviewerModelBinding?: false | PrReadinessEvidenceBinding;
  onReviewerModelBinding?: () => void;
  expectations?: PrReadinessExpectations;
  /**
   * Trusted host opt-in (#151): this exact repository and base may have no
   * branch protection. Off by default. It requires a verified unprotected
   * branch with no applicable rules, then one authorized human approval on
   * the exact head; unverifiable policy stays unknown.
   */
  unprotectedTarget?: GitHubUnprotectedTarget;
}): Promise<PrReadinessRecord> {
  const { project } = options;
  if (project.hub.kind !== "github" || !project.hub.pullRequest)
    return evaluatePrReadiness({
      repository:
        project.hub.kind === "github"
          ? project.hub.repository
          : `${project.hub.organization}/${project.hub.project}/${project.hub.repository}`,
      pullRequest: project.hub.pullRequest ?? 1,
      pr: null,
      checks: null,
      humanApproval: {
        state: "unknown",
        requiredCount: 1,
        approvals: [],
        reason:
          project.hub.kind === "github"
            ? "change request registration required"
            : "ADO readiness unsupported in this slice",
      },
      localValidation: options.localValidation,
      observationDigest: null,
    });
  const first = await readOnce(
    options.transport,
    project,
    options.signal,
    options.unprotectedTarget,
  );
  const second = await readOnce(
    options.transport,
    project,
    options.signal,
    options.unprotectedTarget,
  );
  const modelBinding = options.reviewerModelBinding;
  const matches = ({ pr, headRepository }: typeof first) =>
    modelBinding &&
    pr?.state === "open" &&
    !pr.merged &&
    pr.headRevision === options.expectations?.headRevision &&
    pr.headRef === modelBinding.headRef &&
    pr.baseRef === modelBinding.baseRef &&
    headRepository === modelBinding.headRepository;
  const modelBound = matches(first) && matches(second);
  if (modelBound) options.onReviewerModelBinding?.();
  return evaluatePrReadiness({
    repository: project.hub.repository,
    pullRequest: project.hub.pullRequest,
    pr: second.pr,
    checks: second.checks,
    humanApproval: second.humanApproval,
    lastPushApproval: second.lastPushApproval,
    codeOwnerApproval: second.codeOwnerApproval,
    localValidation: options.localValidation,
    agentEvidence:
      modelBinding === undefined || modelBound
        ? options.agentEvidence
        : options.agentEvidence?.filter(
            (item) =>
              prReadinessAgentEvidenceSchema.safeParse(item).data?.kind !==
              "reviewer-model-family",
          ),
    expectations: options.expectations,
    observationDigest: second.pr ? second.fingerprint : null,
    observationChanged: first.fingerprint !== second.fingerprint,
  });
}

const adoPrStateSchema = z.object({
  status: z.enum(["active", "completed", "abandoned"]),
  lastMergeSourceCommit: z.object({ commitId: z.string() }),
  sourceRefName: z.string().startsWith("refs/heads/"),
  targetRefName: z.string().startsWith("refs/heads/"),
  createdBy: z.object({ id: adoId }),
});

export const adoReadinessDeadlineReason =
  "ADO readiness observation deadline exceeded";

/** Rejects as soon as the signal aborts, even if the transport ignores it. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

async function readAdoOnce(
  transport: OrchestrationHubTransport,
  project: OrchestrationProject,
  authorizedApprovers: ReadonlySet<string>,
  signal: AbortSignal,
) {
  if (project.hub.kind !== "ado" || !project.hub.pullRequest)
    throw new Error("ADO PR binding required");
  const hub = project.hub;
  const base = `https://dev.azure.com/${encodeURIComponent(hub.organization)}/${encodeURIComponent(hub.project)}`;
  const prUrl = `${base}/_apis/git/repositories/${encodeURIComponent(hub.repository)}/pullrequests/${hub.pullRequest}`;
  let raw: unknown = null;
  let pr: PrReadinessInput["pr"] = null;
  try {
    raw = await transport(`${prUrl}?api-version=7.1`, signal);
    const parsed = adoPrStateSchema.parse(raw);
    pr = {
      state: parsed.status === "active" ? "open" : "closed",
      merged: parsed.status === "completed",
      headRevision: parsed.lastMergeSourceCommit.commitId,
      headRef: parsed.sourceRefName.slice("refs/heads/".length),
      baseRef: parsed.targetRefName.slice("refs/heads/".length),
      authorId: parsed.createdBy.id.toLowerCase(),
    };
  } catch {
    pr = null;
  }
  // The classifier judges exactly the PR, policies and iteration the hub read.
  const seen: {
    pr?: unknown;
    policies?: unknown;
    iterations?: unknown;
    evaluations?: unknown;
  } = {};
  const checks = pr
    ? await createAdoOrchestrationHub(async (url, hubSignal) => {
        const value = await transport(url, hubSignal);
        if (url === `${prUrl}?api-version=7.1`) seen.pr = value;
        else if (url.startsWith(`${base}/_apis/git/policy/configurations?`))
          seen.policies = value;
        else if (url.startsWith(`${prUrl}/iterations?`))
          seen.iterations = value;
        else if (url.startsWith(`${base}/_apis/policy/evaluations?`))
          seen.evaluations = value;
        return value;
      })(project, signal, {
        sourceBranch: pr.headRef,
        targetBranch: pr.baseRef,
      })
    : null;
  const iterations = z
    .object({ value: z.array(z.object({ id: z.number() }).passthrough()) })
    .safeParse(seen.iterations);
  const latestIteration = iterations.success
    ? [...iterations.data.value].sort((a, b) => b.id - a.id)[0]
    : undefined;
  const policies = z
    .object({ value: z.array(z.unknown()) })
    .safeParse(seen.policies);
  const evaluations = z
    .object({ value: z.array(z.unknown()) })
    .safeParse(seen.evaluations);
  // Changed paths are read only when a required-reviewer policy has path filters.
  const pathFiltered = (policies.data?.value ?? []).some((value) => {
    const policy = adoPolicySchema.safeParse(value);
    return (
      policy.success &&
      policy.data.isEnabled &&
      policy.data.isBlocking &&
      policy.data.type.id === adoRequiredReviewersPolicyType &&
      adoPolicyPathFilters(policy.data.settings)?.length !== 0
    );
  });
  let changes: unknown = null;
  if (pr && pathFiltered && typeof latestIteration?.id === "number") {
    try {
      changes = await transport(
        `${prUrl}/iterations/${latestIteration.id}/changes?$compareTo=0&$top=${adoChangesPageSize}&api-version=7.1`,
        signal,
      );
    } catch {
      changes = null;
    }
  }
  const reviewers = z
    .object({ reviewers: z.array(z.object({ id: z.string() }).passthrough()) })
    .safeParse(seen.pr);
  const authorization: Record<string, PrReviewerAuthorization> = {};
  for (const reviewer of reviewers.data?.reviewers ?? []) {
    const id = reviewer.id.toLowerCase();
    authorization[id] = authorizedApprovers.has(id)
      ? "authorized"
      : "unauthorized";
  }
  const humanApproval = pr
    ? classifyAdoPrHumanApproval({
        pullRequest: seen.pr,
        latestIteration,
        policies: policies.success ? policies.data.value : undefined,
        headRevision: pr.headRevision,
        authorization,
        changes,
        evaluations: evaluations.success ? evaluations.data.value : undefined,
      })
    : {
        state: "unknown" as const,
        requiredCount: 1,
        approvals: [],
        reason: "pull request unobservable",
      };
  // A push between the direct read and the hub's read is a change, not a match.
  const consistent =
    !pr ||
    seen.pr === undefined ||
    adoPrStateSchema.safeParse(seen.pr).data?.lastMergeSourceCommit.commitId ===
      pr.headRevision;
  const fingerprint = digest({
    raw,
    checks,
    hubPr: seen.pr ?? null,
    policies: seen.policies ?? null,
    iterations: seen.iterations ?? null,
    evaluations: seen.evaluations ?? null,
    changes,
  });
  return { pr, checks, humanApproval, fingerprint, consistent };
}

/**
 * GET-only exact-head ADO readiness. Reuses the ADO hub, reads twice and
 * reports `stale` on any change. Reviewer authorization is the configured
 * approver allowlist. A deadline makes the record `unknown`; it never makes
 * a vote, completion, merge or abandonment call.
 */
export async function observeAdoPrReadiness(options: {
  transport: OrchestrationHubTransport;
  project: OrchestrationProject;
  signal: AbortSignal;
  localValidation: unknown;
  authorizedApprovers: readonly string[];
  deadlineMs: number;
  agentEvidence?: readonly unknown[];
  expectations?: PrReadinessExpectations;
}): Promise<PrReadinessRecord> {
  const { project } = options;
  if (project.hub.kind !== "ado" || !project.hub.pullRequest)
    throw new Error("ADO readiness requires an exact ADO PR binding");
  const repository = `${project.hub.organization}/${project.hub.project}/${project.hub.repository}`;
  const pullRequest = project.hub.pullRequest;
  const unknownRecord = (reason: string) =>
    evaluatePrReadiness({
      provider: "ado",
      repository,
      pullRequest,
      pr: null,
      checks: null,
      humanApproval: {
        state: "unknown",
        requiredCount: 1,
        approvals: [],
        reason,
      },
      localValidation: options.localValidation,
      observationDigest: null,
    });
  const deadline = AbortSignal.timeout(options.deadlineMs);
  const bounded = AbortSignal.any([options.signal, deadline]);
  const approvers = new Set(
    options.authorizedApprovers.map((id) => id.toLowerCase()),
  );
  const transport: OrchestrationHubTransport = (url, signal) =>
    untilAborted(options.transport(url, signal), signal);
  let first, second;
  try {
    first = await readAdoOnce(transport, project, approvers, bounded);
    second = await readAdoOnce(transport, project, approvers, bounded);
  } catch (error) {
    options.signal.throwIfAborted();
    if (deadline.aborted) return unknownRecord(adoReadinessDeadlineReason);
    throw error;
  }
  options.signal.throwIfAborted();
  // Reads swallow transport errors; an expired deadline is still unknown.
  if (deadline.aborted) return unknownRecord(adoReadinessDeadlineReason);
  return evaluatePrReadiness({
    provider: "ado",
    repository,
    pullRequest,
    pr: second.pr,
    checks: second.checks,
    humanApproval: second.humanApproval,
    localValidation: options.localValidation,
    agentEvidence: options.agentEvidence,
    expectations: options.expectations,
    observationDigest: second.pr ? second.fingerprint : null,
    observationChanged:
      first.fingerprint !== second.fingerprint ||
      !first.consistent ||
      !second.consistent,
  });
}
