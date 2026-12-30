import { describe, expect, it } from "vitest";
import {
  digest,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import {
  buildPostPrReviewEvidence,
  postPrReviewEvidenceSchema,
  buildInitialReviewEvidence,
  initialReviewEvidenceSchema,
} from "./OrchestrationReviewEvidence.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
const retained = "c".repeat(40);

function fixture() {
  const validation = {
    revision: head,
    configurationRevision: 4,
    commandsDigest: digest(["registered-check"]),
    state: "passed",
    evaluatedScope: 2,
    checks: [
      {
        name: "regression",
        state: "passed",
        exitCode: 0,
        evaluatedScope: 2,
        stdoutDigest: digest("receipt"),
        stderrDigest: digest(""),
      },
    ],
  };
  const provenance = {
    trust: "trusted-local",
    backendAttested: false,
    revision: head,
    remoteHead: retained,
    retainedLocalHead: retained,
    targetRevision: base,
    parents: [retained, base],
    scopes: ["src"],
    changedPaths: ["src/value.txt"],
    diffAgainstTarget: "+fixed value",
    diffAgainstRetainedHead: "+merged fixed value",
  };
  const request: OrchestrationWorkerRequest = {
    stage: "review",
    invocation: "pr-review-operation",
    intent: digest({ operation: "operation", validation }),
    project: { id: "api", repositoryRoot: "C:\\fixture" },
    task: {
      id: "repair",
      projectId: "api",
      title: "Repair",
      brief: "Unchanged approved scope",
      branch: "repair",
      baseBranch: base,
      scopes: ["src"],
      dependsOn: [],
      requiresContracts: [],
      providesContracts: [],
      acceptance: [{ label: "regression", command: "registered-check" }],
      labels: [],
    },
    revision: head,
    baseRevision: base,
    artifacts: {
      implement: JSON.stringify({
        retainedImplementation: "original implementation",
        postPublicationFix: { kind: "completed", artifact: "fix" },
        provenance,
      }),
      verify: JSON.stringify(validation),
    },
    contracts: { "api:contract": digest("contract") },
    failures: [],
  };
  return { request, validation, provenance };
}

describe("host-captured review evidence", () => {
  it("binds the exact pre-binding request, complete validation and provenance", () => {
    const { request, validation, provenance } = fixture();
    const evidence = buildPostPrReviewEvidence(request);
    expect(evidence).toEqual({
      schemaVersion: 1,
      invocation: request.invocation,
      intent: request.intent,
      projectId: "api",
      taskId: "repair",
      branch: "repair",
      revision: head,
      baseRevision: base,
      scopes: ["src"],
      artifactsDigest: digest(request.artifacts),
      contractsDigest: digest(request.contracts),
      preBindingRequestDigest: digest(request),
      validation,
      provenance,
      sourceTimestamp: null,
    });
    expect(postPrReviewEvidenceSchema.parse(evidence)).toEqual(evidence);
    expect(buildPostPrReviewEvidence(structuredClone(request))).toEqual(
      evidence,
    );
    request.task.scopes.push("other");
    request.contracts["api:contract"] = digest("changed");
    request.artifacts.implement = "mutated later";
    expect(evidence.scopes).toEqual(["src"]);
    expect(evidence.provenance).toEqual(provenance);
    expect(evidence.validation).toEqual(validation);
  });
  it("accepts and binds host validation provenance (OS/runtime, command, limitations)", () => {
    const { request, validation } = fixture();
    const withProvenance = {
      ...validation,
      host: {
        platform: "win32",
        release: "10.0",
        arch: "x64",
        node: "v22.0.0",
      },
      limitations: ["Host-run checks: executed on this host without a sandbox"],
      checks: validation.checks.map((check) => ({
        ...check,
        command: "npm run test",
      })),
    };
    request.artifacts.verify = JSON.stringify(withProvenance);
    expect(buildPostPrReviewEvidence(request).validation).toEqual(
      withProvenance,
    );
    request.artifacts.verify = JSON.stringify({
      ...withProvenance,
      host: { ...withProvenance.host, environment: "leak" },
    });
    expect(() => buildPostPrReviewEvidence(request)).toThrow(
      "Invalid post-PR review evidence",
    );
  });
  function initialFixture(
    changeOriginal?: (request: OrchestrationWorkerRequest) => void,
  ) {
    const original = fixture().request;
    original.stage = "implement";
    original.invocation = "original-implementation";
    original.task.baseBranch = "main";
    original.artifacts = { specify: "approved spec", plan: "approved plan" };
    changeOriginal?.(original);
    const binding = {
      namespace: "workspace",
      runKey: "github/api/1",
      proposalId: "approved-proposal",
      proposalDigest: digest("proposal"),
      sourceRevision: "opaque-hub-source-v7",
      configurationRevision: 4,
      originalRequestDigest: digest(original),
      taskDigest: digest(original.task),
      approvedArtifactsDigest: digest(original.artifacts),
    };
    const context = {
      binding,
      bindingDigest: digest(binding),
      initialRevision: head,
      attempt: 1,
      originalRequest: original,
    };
    const wrapper = {
      revision: head,
      validation: fixture().validation,
      approvedArtifacts: structuredClone(original.artifacts),
      originalImplementationInvocation: original.invocation,
      originalImplementationRequestDigest: digest(original),
      trust: "trusted-local",
      backendAttested: false,
    };
    const request = structuredClone(original);
    request.stage = "review";
    request.invocation = "actual-review";
    request.intent = digest("unchanged-review-intent");
    request.task.brief += "\nReview instruction";
    const capture = () => {
      request.artifacts.verify = JSON.stringify(wrapper);
      return buildInitialReviewEvidence(request, context);
    };
    return { request, original, context, wrapper, capture };
  }

  describe("host-captured initial-review evidence", () => {
    it("captures complete validation and original run identity without invented merge provenance", () => {
      const f = initialFixture();
      const evidence = f.capture();
      expect(evidence).toEqual({
        schemaVersion: 1,
        producer: "initial-review",
        invocation: f.request.invocation,
        intent: f.request.intent,
        projectId: f.request.project.id,
        taskId: f.request.task.id,
        branch: f.request.task.branch,
        revision: head,
        baseRevision: base,
        scopes: ["src"],
        artifactsDigest: digest(f.request.artifacts),
        contractsDigest: digest(f.request.contracts),
        preBindingRequestDigest: digest(f.request),
        binding: f.context.binding,
        bindingDigest: f.context.bindingDigest,
        initialRevision: head,
        attempt: 1,
        approvedArtifactsDigest: digest(f.original.artifacts),
        originalImplementationInvocation: f.original.invocation,
        originalImplementationRequestDigest: digest(f.original),
        validationDigest: digest(f.wrapper.validation),
        validation: f.wrapper.validation,
        trust: "trusted-local",
        backendAttested: false,
        sourceTimestamp: null,
      });
      expect(f.request.task.baseBranch).toBe("main");
      expect(evidence.binding.sourceRevision).toBe("opaque-hub-source-v7");
      expect(initialReviewEvidenceSchema.parse(evidence)).toEqual(evidence);
      expect(f.capture()).toEqual(evidence);
      f.request.task.scopes.push("other");
      f.wrapper.validation.checks[0]!.name = "later mutation";
      f.context.binding.sourceRevision = "later source";
      expect(evidence.scopes).toEqual(["src"]);
      expect(evidence.validation.checks[0]!.name).toBe("regression");
      expect(evidence.binding.sourceRevision).toBe("opaque-hub-source-v7");
    });

    it("retains host validation provenance in initial-review evidence", () => {
      const f = initialFixture();
      const host = {
        platform: "linux",
        release: "6.0",
        arch: "x64",
        node: "v22.0.0",
      };
      Object.assign(f.wrapper.validation, {
        host,
        limitations: ["Host-run checks"],
      });
      Object.assign(f.wrapper.validation.checks[0]!, {
        command: "node check.js",
      });
      const evidence = f.capture();
      expect(evidence.validation).toEqual(f.wrapper.validation);
      expect(initialReviewEvidenceSchema.parse(evidence)).toEqual(evidence);
    });

    it("represents absent optional baseline and validation metadata as null, retaining partial coverage", () => {
      const f = initialFixture((original) => {
        delete original.baseRevision;
      });
      Object.assign(f.wrapper, {
        validation: {
          state: "passed",
          evaluatedScope: 3,
          checks: [{ state: "passed", evaluatedScope: 2 }, { state: "passed" }],
          extension: { notAuthority: true },
        },
      });
      const evidence = f.capture();
      expect(evidence.baseRevision).toBeNull();
      expect(evidence.validation).toEqual({
        revision: null,
        configurationRevision: null,
        commandsDigest: null,
        state: "passed",
        evaluatedScope: 3,
        checks: [
          {
            name: null,
            state: "passed",
            exitCode: null,
            evaluatedScope: 2,
            stdoutDigest: null,
            stderrDigest: null,
          },
          {
            name: null,
            state: "passed",
            exitCode: null,
            evaluatedScope: null,
            stdoutDigest: null,
            stderrDigest: null,
          },
        ],
      });
      expect(evidence.validationDigest).toBe(digest(f.wrapper.validation));
      expect(evidence.validation).not.toHaveProperty("extension");
      expect(
        JSON.parse(f.request.artifacts.verify!).validation.extension,
      ).toEqual({ notAuthority: true });
    });

    it.each([
      "artifact",
      "contract",
      "scope",
      "baseline",
      "revision",
      "intent",
      "invocation",
      "validation-extension",
    ] as const)("captures exact digest sensitivity to %s", (mode) => {
      const before = initialFixture().capture();
      const f = initialFixture((original) => {
        if (mode === "artifact") original.artifacts.plan += " changed";
        if (mode === "contract")
          original.contracts.extra = digest("new contract");
        if (mode === "scope") original.task.scopes = ["src/value.txt"];
        if (mode === "baseline") original.baseRevision = retained;
      });
      if (mode === "revision")
        f.request.revision =
          f.wrapper.revision =
          f.wrapper.validation.revision =
            retained;
      if (mode === "intent") f.request.intent = digest("other intent");
      if (mode === "invocation") f.request.invocation = "other-review";
      if (mode === "validation-extension")
        Object.assign(f.wrapper.validation, { extension: "still hashed" });
      const after = f.capture();
      expect(digest(after)).not.toBe(digest(before));
      expect(after.preBindingRequestDigest).not.toBe(
        before.preBindingRequestDigest,
      );
      expect(after.intent).toBe(f.request.intent);
    });

    it.each([
      "stage",
      "original-stage",
      "project",
      "task-project",
      "task",
      "scopes",
      "missing-revision",
      "malformed-base",
      "base-disagreement",
      "binding",
      "binding-digest",
      "original-request",
      "approved-artifacts",
      "wrapper-revision",
      "wrapper-invocation",
      "wrapper-request",
      "wrapper-artifacts",
      "wrapper-trust",
      "wrapper-attestation",
      "validation-revision",
      "validation-config",
      "missing-checks",
      "failed-check",
      "failed-validation",
      "zero-total",
      "zero-check",
      "coverage-total",
      "nonzero-exit",
      "malformed-commands",
      "malformed-output",
      "malformed-name",
      "null-metadata",
      "already-bound",
    ] as const)(
      "rejects %s before producing initial-review evidence",
      (mode) => {
        const f = initialFixture();
        if (mode === "stage") f.request.stage = "fix";
        if (mode === "original-stage") f.original.stage = "review";
        if (mode === "project") f.request.project.id = "other";
        if (mode === "task-project") f.request.task.projectId = "other";
        if (mode === "task") f.request.task.branch = "other";
        if (mode === "scopes") f.request.task.scopes = ["src/*"];
        if (mode === "missing-revision") delete f.request.revision;
        if (mode === "malformed-base") f.request.baseRevision = "main";
        if (mode === "base-disagreement") f.request.baseRevision = retained;
        if (mode === "binding") f.context.binding.configurationRevision++;
        if (mode === "binding-digest")
          f.context.bindingDigest = digest("other");
        if (mode === "original-request") f.original.invocation = "other";
        if (mode === "approved-artifacts") f.request.artifacts.plan = "other";
        if (mode === "wrapper-revision") f.wrapper.revision = retained;
        if (mode === "wrapper-invocation")
          f.wrapper.originalImplementationInvocation = "other";
        if (mode === "wrapper-request")
          f.wrapper.originalImplementationRequestDigest = digest("other");
        if (mode === "wrapper-artifacts")
          f.wrapper.approvedArtifacts.plan = "other";
        if (mode === "wrapper-trust") f.wrapper.trust = "untrusted";
        if (mode === "wrapper-attestation") f.wrapper.backendAttested = true;
        if (mode === "validation-revision")
          f.wrapper.validation.revision = base;
        if (mode === "validation-config")
          f.wrapper.validation.configurationRevision++;
        if (mode === "missing-checks") f.wrapper.validation.checks = [];
        if (mode === "failed-check")
          f.wrapper.validation.checks[0]!.state = "failed";
        if (mode === "failed-validation") f.wrapper.validation.state = "failed";
        if (mode === "zero-total") f.wrapper.validation.evaluatedScope = 0;
        if (mode === "zero-check")
          f.wrapper.validation.checks[0]!.evaluatedScope = 0;
        if (mode === "coverage-total") f.wrapper.validation.evaluatedScope++;
        if (mode === "nonzero-exit")
          f.wrapper.validation.checks[0]!.exitCode = 1;
        if (mode === "malformed-commands")
          f.wrapper.validation.commandsDigest = "bad";
        if (mode === "malformed-output")
          f.wrapper.validation.checks[0]!.stdoutDigest = "bad";
        if (mode === "malformed-name")
          f.wrapper.validation.checks[0]!.name = "";
        if (mode === "null-metadata")
          Object.assign(f.wrapper.validation, { revision: null });
        if (mode === "already-bound")
          Object.assign(f.wrapper, { evidenceBinding: {} });
        expect(() => f.capture()).toThrow("Invalid initial-review evidence");
      },
    );

    it("rejects malformed present metadata even when optional in the public contract", () => {
      for (const metadata of [
        { revision: "main" },
        { configurationRevision: 0 },
        { checks: [{ state: "passed", evaluatedScope: -1 }] },
        { checks: [{ state: "passed", stderrDigest: null }] },
        { checks: [{ state: "passed", exitCode: "0" }] },
      ]) {
        const f = initialFixture();
        Object.assign(f.wrapper.validation, metadata);
        expect(() => f.capture()).toThrow("Invalid initial-review evidence");
      }
    });

    it("keeps versioned envelope fields strict, including nested normalized metadata", () => {
      const evidence = initialFixture().capture();
      for (const extra of [
        { schemaVersion: 2 },
        { producer: "post-pr" },
        { permission: "publish" },
        { validation: { ...evidence.validation, policyOverride: true } },
        { binding: { ...evidence.binding, permission: "publish" } },
        {
          validation: {
            ...evidence.validation,
            checks: [{ ...evidence.validation.checks[0], authority: "clean" }],
          },
        },
      ]) {
        expect(() =>
          initialReviewEvidenceSchema.parse({ ...evidence, ...extra }),
        ).toThrow();
      }
    });
  });
  it.each([
    "artifact",
    "contract",
    "scope",
    "revision",
    "intent",
    "invocation",
  ] as const)(
    "is sensitive to captured %s changes without redefining intent",
    (change) => {
      const { request, provenance, validation } = fixture();
      const original = buildPostPrReviewEvidence(request);
      if (change === "artifact") request.artifacts.plan = "changed plan";
      if (change === "contract")
        request.contracts["api:contract"] = digest("changed");
      if (change === "scope") {
        request.task.scopes = provenance.scopes = ["src/value.txt"];
        request.artifacts.implement = JSON.stringify({ provenance });
      }
      if (change === "revision") {
        request.revision =
          provenance.revision =
          validation.revision =
            "d".repeat(40);
        request.artifacts.implement = JSON.stringify({ provenance });
        request.artifacts.verify = JSON.stringify(validation);
      }
      if (change === "intent") request.intent = digest("new intent");
      if (change === "invocation") request.invocation = "new invocation";
      const changed = buildPostPrReviewEvidence(request);
      expect(digest(changed)).not.toBe(digest(original));
      expect(changed.preBindingRequestDigest).not.toBe(
        original.preBindingRequestDigest,
      );
      expect(changed.intent).toBe(request.intent);
      if (change === "artifact")
        expect(changed.artifactsDigest).not.toBe(original.artifactsDigest);
      if (change === "contract")
        expect(changed.contractsDigest).not.toBe(original.contractsDigest);
    },
  );

  it.each([
    "missing-head",
    "missing-base",
    "missing-validation",
    "missing-provenance",
    "validation-revision",
    "target-revision",
    "provenance-revision",
    "task-project",
    "task-base",
    "scopes",
    "outside-scope",
    "nonliteral-scope",
    "missing-parents",
    "self-parent",
    "zero-coverage",
    "coverage-total",
    "missing-checks",
    "failed-check",
    "nonzero-exit",
    "missing-command-digest",
    "missing-output-digest",
    "attested",
    "empty-target-diff",
    "already-bound",
    "unknown-validation-field",
  ] as const)("rejects %s evidence", (change) => {
    const { request, validation, provenance } = fixture();
    const implementation: Record<string, unknown> = { provenance };
    if (change === "missing-head") delete request.revision;
    if (change === "missing-base") delete request.baseRevision;
    if (change === "validation-revision") validation.revision = base;
    if (change === "target-revision") provenance.targetRevision = retained;
    if (change === "provenance-revision") provenance.revision = base;
    if (change === "task-project") request.task.projectId = "other";
    if (change === "task-base") request.task.baseBranch = retained;
    if (change === "scopes") provenance.scopes = ["other"];
    if (change === "outside-scope")
      provenance.changedPaths = ["src-other/value.txt"];
    if (change === "nonliteral-scope")
      request.task.scopes = provenance.scopes = ["src/*"];
    if (change === "missing-parents") provenance.parents = [];
    if (change === "self-parent") provenance.parents = [head];
    if (change === "zero-coverage") validation.evaluatedScope = 0;
    if (change === "coverage-total") validation.evaluatedScope++;
    if (change === "missing-checks") validation.checks = [];
    if (change === "failed-check") validation.checks[0]!.state = "failed";
    if (change === "nonzero-exit") validation.checks[0]!.exitCode = 1;
    if (change === "missing-command-digest") validation.commandsDigest = "";
    if (change === "missing-output-digest")
      validation.checks[0]!.stdoutDigest = "";
    if (change === "attested") provenance.backendAttested = true;
    if (change === "empty-target-diff") provenance.diffAgainstTarget = "";
    if (change === "already-bound") implementation.evidenceBinding = {};
    if (change === "unknown-validation-field")
      Object.assign(validation, { policyOverride: true });
    request.artifacts.implement = JSON.stringify(implementation);
    request.artifacts.verify = JSON.stringify(validation);
    if (change === "missing-validation") delete request.artifacts.verify;
    if (change === "missing-provenance") request.artifacts.implement = "{}";
    expect(() => buildPostPrReviewEvidence(request)).toThrow(
      /review evidence/i,
    );
  });

  it("allows an empty retained-head diff for candidate reuse, not an empty target diff", () => {
    const { request, provenance } = fixture();
    provenance.retainedLocalHead = head;
    provenance.diffAgainstRetainedHead = "";
    request.artifacts.implement = JSON.stringify({ provenance });
    expect(
      buildPostPrReviewEvidence(request).provenance.diffAgainstRetainedHead,
    ).toBe("");
  });

  it("accepts observed bracketed Git filenames under an approved directory scope", () => {
    const { request, provenance } = fixture();
    provenance.changedPaths = ["src/app/[slug]/page.tsx"];
    request.artifacts.implement = JSON.stringify({ provenance });
    expect(buildPostPrReviewEvidence(request).provenance.changedPaths).toEqual([
      "src/app/[slug]/page.tsx",
    ]);
  });

  it.each([
    "src-other/app/[slug]/page.tsx",
    "src/../other/[slug]/page.tsx",
    "/src/app/[slug]/page.tsx",
  ])(
    "rejects observed bracketed filenames outside literal scope: %s",
    (file) => {
      const { request, provenance } = fixture();
      provenance.changedPaths = [file];
      request.artifacts.implement = JSON.stringify({ provenance });
      expect(() => buildPostPrReviewEvidence(request)).toThrow(
        /review evidence/i,
      );
    },
  );

  it("still rejects bracket patterns in configured scopes", () => {
    const { request, provenance } = fixture();
    request.task.scopes = provenance.scopes = ["src/[slug]"];
    provenance.changedPaths = ["src/[slug]/page.tsx"];
    request.artifacts.implement = JSON.stringify({ provenance });
    expect(() => buildPostPrReviewEvidence(request)).toThrow(
      /review evidence/i,
    );
  });

  it("rejects extra fields and unsupported versions in the v1 binding", () => {
    const evidence = buildPostPrReviewEvidence(fixture().request);
    expect(() =>
      postPrReviewEvidenceSchema.parse({ ...evidence, schemaVersion: 2 }),
    ).toThrow();
    expect(() =>
      postPrReviewEvidenceSchema.parse({ ...evidence, permission: "merge" }),
    ).toThrow();
  });
});
