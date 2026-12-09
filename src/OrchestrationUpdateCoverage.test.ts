import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createInstructionEvaluation,
  summarizeInstructionEvaluation,
} from "./InstructionEvaluation.js";
import {
  createAdoOrchestrationHub,
  createGitHubOrchestrationHub,
} from "./MultiProjectHubs.js";
import {
  digest,
  evaluateOrchestrationChecks,
  type OrchestrationProject,
} from "./MultiProjectProtocol.js";
import { postPrReviewEvidenceSchema } from "./OrchestrationReviewEvidence.js";
import { workspacePhaseDefinitionSchema } from "./OrchestrationWorkspaceContract.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const name = z.string().min(1);
const identitySchema = z.strictObject({
  account: name,
  projectId: name,
  repository: name,
  scopes: z.array(name).min(1),
  sourceRevision: revision,
  upstreamRevision: revision,
  contentDigest: hash,
  policyRevision: hash,
  evaluatorDigest: hash,
  runtimeDefinitionDigest: hash,
  pluginManifestDigest: hash,
});
const declaration = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("known"), value: name }),
  z.strictObject({ state: z.literal("unknown"), reason: name }),
]);
const candidateSchema = z.strictObject({
  identity: identitySchema,
  owner: declaration,
  license: declaration,
  provenance: declaration,
  permissionDelta: z.discriminatedUnion("state", [
    z.strictObject({
      state: z.literal("known"),
      added: z.array(name),
      removed: z.array(name),
    }),
    z.strictObject({ state: z.literal("unknown"), reason: name }),
  ]),
  requiredLocalCheckIds: z.array(name),
});
const receiptSchema = z.strictObject({
  evidenceKind: z.literal("synthetic-local-contract"),
  checkId: name,
  command: z.array(name).min(1),
  binding: identitySchema,
  outcome: z.enum(["passed", "failed", "pending", "neutral", "unknown"]),
  coverage: z.discriminatedUnion("state", [
    z.strictObject({
      state: z.literal("known"),
      evaluatedScope: z.number().int().nonnegative(),
    }),
    z.strictObject({ state: z.literal("unknown"), reason: name }),
  ]),
  stdoutDigest: hash,
  stderrDigest: hash,
});
const mutations = [
  "none",
  "missing-requirement",
  "duplicate-requirement",
  "missing-receipt",
  "duplicate-receipt",
  "unexpected-receipt",
  "stale-source",
  "stale-policy",
  "evaluator-substitution",
  "runtime-mismatch",
  "manifest-mismatch",
  "scope-mismatch",
  "account-mismatch",
  "content-mismatch",
  "upstream-mismatch",
  "failed",
  "pending",
  "neutral",
  "unknown-result",
  "unknown-coverage",
  "zero-coverage",
  "missing-output",
  "wrong-command",
  "unknown-owner",
  "unknown-license",
  "unknown-provenance",
  "unknown-permissions",
  "expanded-permissions",
] as const;
const fixture = z
  .strictObject({
    schemaVersion: z.literal(1),
    evidenceKind: z.literal("synthetic-local-contract"),
    policy: z.strictObject({
      revision: hash,
      evaluatorDigest: hash,
      requiredLocalChecks: z
        .array(
          z.strictObject({
            id: name,
            command: z.array(name).min(1),
          }),
        )
        .length(3),
    }),
    baseline: identitySchema,
    candidate: candidateSchema,
    cases: z
      .array(
        z.strictObject({
          id: name,
          mutation: z.enum(mutations),
          expected: z.enum(["eligible-for-human-review", "blocked"]),
        }),
      )
      .min(1),
  })
  .parse(
    JSON.parse(
      readFileSync(
        path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          "..",
          "docs",
          "features",
          "agentic-evidence-roadmap",
          "p1-local-candidate-fixtures.json",
        ),
        "utf8",
      ),
    ),
  );
const fixtureDigest = digest(fixture);
function positive() {
  const candidate = structuredClone(fixture.candidate);
  const receipts = fixture.policy.requiredLocalChecks.map((check) =>
    receiptSchema.parse({
      evidenceKind: fixture.evidenceKind,
      checkId: check.id,
      command: check.command,
      binding: candidate.identity,
      outcome: "passed",
      coverage: { state: "known", evaluatedScope: 1 },
      stdoutDigest: digest(`synthetic-stdout:${check.id}`),
      stderrDigest: digest("synthetic-empty-stderr"),
    }),
  );
  return { candidate, receipts };
}

function mutate(mutation: (typeof mutations)[number]) {
  const input = positive();
  const { candidate, receipts } = input;
  const first = receipts[0]!;
  const rebind = () => {
    for (const receipt of receipts)
      receipt.binding = structuredClone(candidate.identity);
  };
  switch (mutation) {
    case "none":
      break;
    case "missing-requirement":
      candidate.requiredLocalCheckIds.pop();
      break;
    case "duplicate-requirement":
      candidate.requiredLocalCheckIds.push(candidate.requiredLocalCheckIds[0]!);
      break;
    case "missing-receipt":
      receipts.pop();
      break;
    case "duplicate-receipt":
      receipts.push(structuredClone(first));
      break;
    case "unexpected-receipt":
      receipts.push({ ...first, checkId: "unregistered-check" });
      break;
    case "stale-source":
      first.binding.sourceRevision = fixture.baseline.sourceRevision;
      break;
    case "stale-policy":
      first.binding.policyRevision = digest("old-policy");
      break;
    case "evaluator-substitution":
      candidate.identity.evaluatorDigest = digest(
        "candidate-selected-evaluator",
      );
      rebind();
      break;
    case "runtime-mismatch":
      first.binding.runtimeDefinitionDigest =
        fixture.baseline.runtimeDefinitionDigest;
      break;
    case "manifest-mismatch":
      first.binding.pluginManifestDigest =
        fixture.baseline.pluginManifestDigest;
      break;
    case "scope-mismatch":
      candidate.identity.scopes = ["other"];
      rebind();
      break;
    case "account-mismatch":
      candidate.identity.account = "other-account";
      rebind();
      break;
    case "content-mismatch":
      candidate.identity.contentDigest = fixture.baseline.contentDigest;
      rebind();
      break;
    case "upstream-mismatch":
      candidate.identity.upstreamRevision = fixture.baseline.upstreamRevision;
      rebind();
      break;
    case "failed":
      first.outcome = "failed";
      break;
    case "pending":
      first.outcome = "pending";
      break;
    case "neutral":
      first.outcome = "neutral";
      break;
    case "unknown-result":
      first.outcome = "unknown";
      break;
    case "unknown-coverage":
      first.coverage = { state: "unknown", reason: "not observed" };
      break;
    case "zero-coverage":
      first.coverage = { state: "known", evaluatedScope: 0 };
      break;
    case "missing-output":
      Reflect.deleteProperty(first, "stdoutDigest");
      break;
    case "wrong-command":
      first.command.push("--changed-command");
      break;
    case "unknown-owner":
      candidate.owner = { state: "unknown", reason: "not declared" };
      break;
    case "unknown-license":
      candidate.license = { state: "unknown", reason: "not declared" };
      break;
    case "unknown-provenance":
      candidate.provenance = { state: "unknown", reason: "not declared" };
      break;
    case "unknown-permissions":
      candidate.permissionDelta = { state: "unknown", reason: "not declared" };
      break;
    case "expanded-permissions":
      candidate.permissionDelta = {
        state: "known",
        added: ["write"],
        removed: [],
      };
      break;
  }
  return input;
}

function compareCandidate(input: unknown, evidence: unknown) {
  const parsed = candidateSchema.safeParse(input);
  const parsedReceipts = z.array(receiptSchema).safeParse(evidence);
  const blockers: string[] = [];
  const result = () => ({
    advisory: blockers.length ? "blocked" : "eligible-for-human-review",
    blockers,
    baselineDigest: digest(fixture.baseline),
    automaticActivation: false,
    changedPins: identitySchema.keyof().options.filter((field) => {
      return (
        parsed.success &&
        digest(fixture.baseline[field]) !== digest(parsed.data.identity[field])
      );
    }),
  });
  if (!parsed.success || !parsedReceipts.success) {
    blockers.push("invalid candidate or local receipt shape");
    return result();
  }
  const candidate = parsed.data;
  const receipts = parsedReceipts.data;
  const trusted = fixture.policy;
  if (
    digest(candidate.identity) !== digest(fixture.candidate.identity) ||
    candidate.identity.policyRevision !== trusted.revision ||
    candidate.identity.evaluatorDigest !== trusted.evaluatorDigest
  )
    blockers.push(
      "candidate differs from host-pinned identity/policy/evaluator",
    );
  if (
    [candidate.owner, candidate.license, candidate.provenance].some(
      (item) => item.state === "unknown",
    )
  ) {
    blockers.push("unknown owner/license/provenance declaration");
  }
  if (
    candidate.permissionDelta.state === "unknown" ||
    candidate.permissionDelta.added.length > 0
  ) {
    blockers.push("unknown or expanded permissions");
  }
  const requiredIds = trusted.requiredLocalChecks.map((check) => check.id);
  if (
    new Set(candidate.requiredLocalCheckIds).size !== requiredIds.length ||
    digest([...candidate.requiredLocalCheckIds].sort()) !==
      digest([...requiredIds].sort())
  )
    blockers.push("candidate requirement set differs from host policy");
  if (
    receipts.length !== requiredIds.length ||
    receipts.some((receipt) => !requiredIds.includes(receipt.checkId))
  )
    blockers.push("missing/extra local receipts");
  for (const required of trusted.requiredLocalChecks) {
    const matches = receipts.filter(
      (receipt) => receipt.checkId === required.id,
    );
    if (matches.length !== 1) {
      blockers.push(`check:${required.id}:cardinality`);
      continue;
    }
    const receipt = matches[0]!;
    if (
      digest(receipt.binding) !== digest(candidate.identity) ||
      digest(receipt.command) !== digest(required.command) ||
      receipt.outcome !== "passed" ||
      receipt.coverage.state !== "known" ||
      receipt.coverage.evaluatedScope <= 0
    )
      blockers.push(`check:${required.id}:identity/command/outcome/coverage`);
  }
  const identity = candidate.identity;
  const runtime = workspacePhaseDefinitionSchema.safeParse({
    stage: "implement",
    agentName: "devsquad:fixture",
    definitionPath: path.resolve("fixture", "agents", "fixture.agent.md"),
    definitionDigest: identity.runtimeDefinitionDigest,
    pluginDirectory: path.resolve("fixture"),
    pluginManifestDigest: identity.pluginManifestDigest,
    model: { id: "fixture-no-model", family: "fixture" },
  });
  if (!runtime.success) blockers.push("invalid declared runtime pin shape");
  const checks = receipts.map((receipt) => ({
    name: receipt.checkId,
    state: receipt.outcome,
    exitCode: receipt.outcome === "passed" ? 0 : 1,
    evaluatedScope:
      receipt.coverage.state === "known" ? receipt.coverage.evaluatedScope : 0,
    stdoutDigest: receipt.stdoutDigest,
    stderrDigest: receipt.stderrDigest,
  }));
  const envelope = postPrReviewEvidenceSchema.safeParse({
    schemaVersion: 1,
    invocation: "synthetic-p1",
    intent: digest(trusted),
    projectId: identity.projectId,
    taskId: "candidate-contract-fixture",
    branch: "fixture/candidate",
    revision: identity.sourceRevision,
    baseRevision: fixture.baseline.sourceRevision,
    scopes: identity.scopes,
    artifactsDigest: identity.contentDigest,
    contractsDigest: digest(trusted),
    preBindingRequestDigest: digest(candidate),
    validation: {
      revision: identity.sourceRevision,
      configurationRevision: 1,
      commandsDigest: digest(trusted.requiredLocalChecks),
      state: "passed",
      evaluatedScope: checks.reduce(
        (sum, check) => sum + check.evaluatedScope,
        0,
      ),
      checks,
    },
    provenance: {
      trust: "trusted-local",
      backendAttested: false,
      revision: identity.sourceRevision,
      remoteHead: identity.sourceRevision,
      retainedLocalHead: fixture.baseline.sourceRevision,
      targetRevision: fixture.baseline.sourceRevision,
      parents: [fixture.baseline.sourceRevision],
      scopes: identity.scopes,
      changedPaths: ["src/fixture.ts"],
      diffAgainstTarget: "Synthetic pin update, not an observed Git diff",
      diffAgainstRetainedHead: "",
    },
    sourceTimestamp: null,
  });
  if (!envelope.success)
    blockers.push("E evidence schema refuses local scope/validation");
  return result();
}

function fixtureEvaluation() {
  return createInstructionEvaluation({
    schemaVersion: 1,
    provider: "fixture-only",
    model: "fixture-no-model",
    tools: [],
    requirementsDigest: digest(fixture.policy.requiredLocalChecks),
    evaluatorDigest: fixture.policy.evaluatorDigest,
    fixtureRevision: fixture.baseline.sourceRevision,
    ordering: "task-repetition-control-candidate",
    tasks: [
      "planning",
      "repair",
      "comment",
      "conflict",
      "negative-scope",
      "negative-routing",
    ].map((kind, index) => ({
      id: `fixture-${index}`,
      kind,
      inputDigest: digest(["synthetic-input", index]),
      labelDigest: digest(["synthetic-label", index]),
    })),
    variants: [
      { id: "control", promptDigest: fixture.baseline.contentDigest },
      {
        id: "candidate",
        promptDigest: fixture.candidate.identity.contentDigest,
      },
    ],
  });
}

describe("P1 dependency and authority boundaries", () => {
  it("retains the complete predeclared comparison matrix, not a vacuous subset", () => {
    expect(fixture.cases.map((item) => item.mutation)).toEqual([...mutations]);
    expect(new Set(fixture.cases.map((item) => item.id)).size).toBe(
      mutations.length,
    );
  });

  it("uses Q1 scheduling without fabricating a completed experiment", () => {
    const evaluation = fixtureEvaluation();
    expect(summarizeInstructionEvaluation(evaluation)).toMatchObject({
      scheduled: 36,
      admitted: 0,
      grades: { pass: 0, fail: 0, not_assessed: 36 },
      usage: { knownAttempts: 0, unknownAttempts: 36 },
    });
    expect(evaluation.manifest.evaluatorDigest).toBe(
      fixture.policy.evaluatorDigest,
    );
    expect(
      evaluation.manifest.variants.map((item) => item.promptDigest),
    ).toEqual([
      fixture.baseline.contentDigest,
      fixture.candidate.identity.contentDigest,
    ]);
  });

  it("enumerates actual local commands but never executes them or grants activation", () => {
    expect(
      new Set(fixture.policy.requiredLocalChecks.map((check) => check.id)).size,
    ).toBe(3);
    expect(fixture.policy.requiredLocalChecks[0]?.command).toEqual([
      "npx",
      "--no-install",
      "vitest",
      "run",
      "src/OrchestrationUpdateCoverage.test.ts",
    ]);
    expect(fixture.policy.requiredLocalChecks[1]?.command).toEqual([
      "npx",
      "--no-install",
      "vitest",
      "run",
      "src/InstructionEvaluation.test.ts",
      "src/OrchestrationReviewEvidence.test.ts",
      "src/MultiProjectHubs.test.ts",
    ]);
    expect(fixture.policy.requiredLocalChecks[2]?.command).toEqual([
      "npm",
      "run",
      "typecheck",
    ]);
    const input = positive();
    const advisory = compareCandidate(input.candidate, input.receipts);
    expect(advisory.changedPins).toEqual([
      "sourceRevision",
      "upstreamRevision",
      "contentDigest",
      "runtimeDefinitionDigest",
      "pluginManifestDigest",
    ]);
    expect(advisory.automaticActivation).toBe(false);
    expect(advisory).not.toHaveProperty("dispatch");
    expect(advisory).not.toHaveProperty("activate");
  });
});

describe("P1 synthetic local candidate contract", () => {
  it.each(fixture.cases)("$id => $expected", ({ mutation, expected }) => {
    const { candidate, receipts } = mutate(mutation);
    const result = compareCandidate(candidate, receipts);
    expect(result.advisory).toBe(expected);
    expect(result.blockers.length > 0).toBe(expected === "blocked");
    expect(result.automaticActivation).toBe(false);
    expect(result.baselineDigest).toBe(digest(fixture.baseline));
    expect(digest(fixture)).toBe(fixtureDigest);
  });
});

describe("P1 injected adapter normalization is not local candidate coverage", () => {
  const sha = fixture.candidate.identity.sourceRevision;
  const project: OrchestrationProject = {
    id: "fixture-project",
    repositoryRoot: process.cwd(),
    mode: "individual",
    hub: { kind: "github", repository: "fixture/repository", pullRequest: 7 },
  };
  const scenarios = [
    {
      kind: "matched",
      mutation: "none",
      normalized: "passed",
      local: "eligible-for-human-review",
    },
    {
      kind: "missing",
      mutation: "missing-receipt",
      normalized: "unknown",
      local: "blocked",
    },
    {
      kind: "duplicate",
      mutation: "duplicate-receipt",
      normalized: "passed",
      local: "blocked",
    },
    {
      kind: "stale",
      mutation: "stale-source",
      normalized: "unknown",
      local: "blocked",
    },
    {
      kind: "neutral",
      mutation: "neutral",
      normalized: "passed",
      local: "blocked",
    },
    {
      kind: "pending",
      mutation: "pending",
      normalized: "pending",
      local: "blocked",
    },
    {
      kind: "failed",
      mutation: "failed",
      normalized: "failed",
      local: "blocked",
    },
    {
      kind: "identity-mismatch",
      mutation: "account-mismatch",
      normalized: "unknown",
      local: "blocked",
    },
  ] as const;

  it.each(scenarios)(
    "GitHub raw $kind => normalized $normalized, local $local",
    async (scenario) => {
      const raw = {
        id: 17,
        name: "fixture",
        head_sha:
          scenario.kind === "stale" ? fixture.baseline.sourceRevision : sha,
        status: scenario.kind === "pending" ? "in_progress" : "completed",
        conclusion:
          scenario.kind === "neutral"
            ? "neutral"
            : scenario.kind === "failed"
              ? "failure"
              : "success",
        app: { id: scenario.kind === "identity-mismatch" ? 999 : 42 },
      };
      const runs =
        scenario.kind === "missing"
          ? []
          : scenario.kind === "duplicate"
            ? [raw, { ...raw, id: 18 }]
            : [raw];
      const transport = vi.fn(async (url: string) => {
        if (url.includes("/protection"))
          return {
            required_status_checks: {
              contexts: ["fixture"],
              checks: [{ context: "fixture", app_id: 42 }],
            },
          };
        if (url.includes("/rules/")) return [];
        if (url.includes("/annotations?")) {
          return [
            {
              path: "src/fixture.ts",
              start_line: 1,
              message: "Synthetic failure",
            },
          ];
        }
        if (url.includes("/check-runs"))
          return { total_count: runs.length, check_runs: runs };
        if (url.includes("/status?")) return { statuses: [] };
        if (url.includes("/issues/")) return { labels: [] };
        if (url === "/repos/fixture/repository/pulls/7")
          return {
            state: "open",
            merged: false,
            head: { sha, ref: "fixture/candidate" },
            base: { ref: "main" },
          };
        throw new Error(`Unexpected fixture read: ${url}`);
      });
      const evidence = await createGitHubOrchestrationHub(transport)(
        project,
        new AbortController().signal,
      );
      expect(evaluateOrchestrationChecks(evidence, sha).state).toBe(
        scenario.normalized,
      );
      expect(evidence.required).toEqual(["fixture@42"]);
      expect(
        transport.mock.calls.some(([url]) =>
          url.includes(`/commits/${sha}/check-runs`),
        ),
      ).toBe(true);
      const local = mutate(scenario.mutation);
      expect(compareCandidate(local.candidate, local.receipts).advisory).toBe(
        scenario.local,
      );
    },
  );

  it.each([
    ...scenarios.map((scenario) => ({
      ...scenario,
      normalized:
        scenario.kind === "duplicate" ? "unknown" : scenario.normalized,
    })),
    {
      kind: "status-iteration-matched",
      mutation: "none",
      normalized: "passed",
      local: "eligible-for-human-review",
    },
    {
      kind: "status-iteration-mismatch",
      mutation: "stale-source",
      normalized: "unknown",
      local: "blocked",
    },
  ] as const)(
    "ADO raw $kind => normalized $normalized, local $local",
    async (scenario) => {
      const statusPolicy = scenario.kind.startsWith("status-iteration");
      const policy = {
        id: 4,
        revision: 2,
        isEnabled: true,
        isBlocking: true,
        settings: { statusName: "fixture", statusGenre: "ci" },
      };
      const evaluation = {
        configuration: {
          id: 4,
          revision: scenario.kind === "identity-mismatch" ? 1 : 2,
        },
        status: "approved",
        context: statusPolicy ? {} : { buildId: 19 },
      };
      const evaluations =
        scenario.kind === "missing"
          ? []
          : scenario.kind === "duplicate"
            ? [evaluation, evaluation]
            : [evaluation];
      const transport = vi.fn(async (url: string) => {
        if (url.includes("/configurations?")) return { value: [policy] };
        if (url.includes("/evaluations?")) return { value: evaluations };
        if (url.includes("/statuses?"))
          return {
            value: statusPolicy
              ? [
                  {
                    context: { name: "fixture", genre: "ci" },
                    iterationId:
                      scenario.kind === "status-iteration-mismatch" ? 2 : 3,
                    state: "succeeded",
                  },
                ]
              : [],
          };
        if (url.includes("/labels?")) return { value: [] };
        if (url.includes("/iterations?"))
          return { value: [{ id: 3, sourceRefCommit: { commitId: sha } }] };
        if (url.includes("/timeline?"))
          return {
            records: [
              {
                issues: [{ type: "error", message: "Synthetic build failure" }],
              },
            ],
          };
        if (url.includes("/build/builds/19?"))
          return {
            sourceVersion:
              scenario.kind === "stale" ? fixture.baseline.sourceRevision : sha,
            status: scenario.kind === "pending" ? "inProgress" : "completed",
            result:
              scenario.kind === "neutral"
                ? "neutral"
                : scenario.kind === "failed"
                  ? "failed"
                  : "succeeded",
          };
        if (url.includes("/pullrequests/7?"))
          return {
            status: "active",
            lastMergeSourceCommit: { commitId: sha },
            repository: { id: "repo-id", project: { id: "project-id" } },
            sourceRefName: "refs/heads/fixture/candidate",
            targetRefName: "refs/heads/main",
          };
        throw new Error(`Unexpected fixture read: ${url}`);
      });
      const evidence = await createAdoOrchestrationHub(transport)(
        {
          ...project,
          hub: {
            kind: "ado",
            organization: "fixture-org",
            project: "fixture-project",
            repository: "fixture-repo",
            pullRequest: 7,
          },
        },
        new AbortController().signal,
      );
      expect(evaluateOrchestrationChecks(evidence, sha).state).toBe(
        scenario.normalized,
      );
      expect(evidence.required).toEqual(["policy:4"]);
      expect(
        transport.mock.calls.some(([url]) => url.includes("/iterations?")),
      ).toBe(true);
      const local = mutate(scenario.mutation);
      expect(compareCandidate(local.candidate, local.receipts).advisory).toBe(
        scenario.local,
      );
    },
  );
});
