import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  nativeReviewKey,
  expiredUnadmittedNativeFix,
  hasCleanInitialReviewEvidence,
  readNativeReviewRecord,
  readNativeReviewModelDiversity,
  runNativeReviewLoop,
  type NativeReviewLoopOptions,
  type NativeReviewRecord,
  type NativeReviewValidation,
} from "./OrchestrationNativeReview.js";
import {
  digest,
  type OrchestrationWorkerReceipt,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import type { WorkspaceStore } from "./OrchestrationWorkspaceContract.js";

const revision = (n: number) => n.toString(16).padStart(40, "0");
const completed = (findings: string[] = []): OrchestrationWorkerReceipt => ({
  kind: "completed",
  artifact: findings.length
    ? "Concrete review evidence: missing edge case"
    : "Reviewed changes and validation; no actionable findings",
  contracts: {},
  findings,
});
function assessed(
  input: OrchestrationWorkerRequest,
  findings: string[] = [],
): Extract<OrchestrationWorkerReceipt, { kind: "completed" }> {
  const receipt = completed(findings) as Extract<
    OrchestrationWorkerReceipt,
    { kind: "completed" }
  >;
  if (input.stage !== "review") return receipt;
  const { reviewContract } = JSON.parse(input.artifacts.verify!);
  return {
    ...receipt,
    artifact: JSON.stringify({
      schemaVersion: 1,
      outcome: "assessed",
      envelopeDigest: reviewContract.envelopeDigest,
      coverage: "complete",
      summary: "Complete scoped assessment from injected reviewer.",
      findings: findings.map((text) => ({
        text,
        envelopeDigest: reviewContract.envelopeDigest,
      })),
      refutations: [],
    }),
  };
}
const positive: NativeReviewValidation = {
  state: "passed",
  evaluatedScope: 3,
  checks: [{ name: "host-unit", state: "passed", evaluatedScope: 3 }],
};
const request = (): OrchestrationWorkerRequest => ({
  invocation: "actual-initial-implementation",
  intent: digest("approved-implementation"),
  stage: "implement",
  project: { id: "api", repositoryRoot: process.cwd() },
  task: {
    id: "issue",
    projectId: "api",
    title: "Approved task",
    brief: "Fix exactly this task",
    branch: "work/issue",
    baseBranch: "main",
    scopes: ["src/value.ts"],
    dependsOn: [],
    requiresContracts: [],
    providesContracts: [],
    acceptance: [{ label: "unit", command: "host-unit" }],
    labels: [],
  },
  artifacts: {
    specify: "Approved specification",
    plan: "Approved scoped plan",
    decompose: "Approved task decomposition",
  },
  baseRevision: revision(0),
  contracts: {},
  failures: [],
});

function fixture() {
  let actual = revision(1);
  const rows = new Map<string, { version: number; value: unknown | null }>();
  const store: Pick<WorkspaceStore, "read" | "compareAndSwap"> = {
    read: (key) =>
      structuredClone(rows.get(key) ?? { version: 0, value: null }),
    compareAndSwap: (key, version, value) => {
      if ((rows.get(key)?.version ?? 0) !== version) return false;
      rows.set(key, { version: version + 1, value: structuredClone(value) });
      return true;
    },
  };
  const execute = vi.fn<NativeReviewLoopOptions["execute"]>(async (input) =>
    assessed(input),
  );
  const validate = vi.fn<NativeReviewLoopOptions["validate"]>(
    async () => positive,
  );
  const onStage = vi.fn<NonNullable<NativeReviewLoopOptions["onStage"]>>(
    async () => {},
  );
  const controller = new AbortController();
  const options: NativeReviewLoopOptions = {
    store,
    namespace: "workspace",
    runKey: "github/api/306",
    proposalId: "proposal-one",
    proposalDigest: digest("approved-proposal"),
    sourceRevision: "source-one",
    configurationRevision: 7,
    request: request(),
    revision: actual,
    timeoutMs: 30_000,
    signal: controller.signal,
    execute,
    resolveRevision: vi.fn(async () => actual),
    validate,
    assertCurrent: vi.fn(async () => {}),
    onStage,
  };
  const key = nativeReviewKey(options.namespace, options.runKey);
  const record = () => store.read(key).value as NativeReviewRecord;
  const replace = (value: NativeReviewRecord) => {
    const previous = store.read(key);
    expect(
      store.compareAndSwap(key, previous.version, value, {
        kind: "fixture",
        at: new Date().toISOString(),
      }),
    ).toBe(true);
  };
  return {
    options,
    store,
    execute,
    validate,
    onStage,
    controller,
    record,
    replace,
    setRevision: (value: string) => {
      actual = value;
    },
  };
}

describe("bounded native named reviewer/fix loop", () => {
  it("E2b typed initial-loop verdict reserves the final contract and retains raw refutations before notification", async () => {
    const f = fixture();
    let raw = "";
    f.execute.mockImplementation(async (input) => {
      const { reviewContract, evidenceBinding, ...verify } = JSON.parse(
        input.artifacts.verify!,
      );
      const preBinding = structuredClone(input);
      preBinding.artifacts.verify = JSON.stringify(verify);
      expect(evidenceBinding.preBindingRequestDigest).toBe(digest(preBinding));
      expect(evidenceBinding.artifactsDigest).toBe(
        digest(preBinding.artifacts),
      );
      expect(reviewContract).toEqual({
        schemaVersion: 1,
        envelopeDigest: digest(evidenceBinding),
      });
      expect(f.record().history.at(-1)).toMatchObject({
        state: "reserved",
        reviewContract,
        requestDigest: digest(input),
      });
      const receipt = assessed(input);
      const verdict = JSON.parse(receipt.artifact);
      verdict.refutations = [
        {
          text: "Captured check refutes the suspected defect",
          envelopeDigest: reviewContract.envelopeDigest,
        },
      ];
      raw = ` \n${JSON.stringify(verdict)}\n `;
      return { ...receipt, artifact: raw };
    });
    f.onStage.mockImplementation(async () => {
      const last = f.record().history.at(-1)!;
      if (last.state === "completed") {
        expect(last.receipt).toMatchObject({ artifact: raw });
        expect(last.reviewVerdict).toMatchObject({
          outcome: "assessed",
          refutations: [expect.any(Object)],
        });
      }
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "clean",
    });
    expect(
      readNativeReviewRecord(
        f.store,
        nativeReviewKey(f.options.namespace, f.options.runKey),
      )!.history.at(-1)!.receipt,
    ).toMatchObject({ artifact: raw });
    expect(hasCleanInitialReviewEvidence(f.record())).toBe(true);
    f.validate.mockClear();
    expect((await runNativeReviewLoop(f.options)).state).toBe("clean");
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.validate).not.toHaveBeenCalled();
  });

  it("keeps a clean review reusable when the optional telemetry write fails", async () => {
    const f = fixture();
    const reviewKey = nativeReviewKey(f.options.namespace, f.options.runKey);
    const write = f.store.compareAndSwap;
    const warning = vi
      .spyOn(process, "emitWarning")
      .mockImplementation(() => {});
    try {
      f.options.readModelObservation = () => undefined;
      f.options.store = {
        ...f.store,
        compareAndSwap: (key, ...args) =>
          key === reviewKey && write(key, ...args),
      };
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: "clean",
      });
      expect(
        readNativeReviewModelDiversity(f.store, f.record().history.at(-1)!),
      ).toEqual({ relationship: "unknown" });
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: "clean",
      });
      expect(f.execute).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledOnce();
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    "legacy-empty",
    "missing",
    "truncated",
    "oversized",
    "fenced",
    "trailing",
    "duplicate",
    "escaped-duplicate",
    "nested-duplicate",
    "nested-escaped-duplicate",
    "stale",
    "stale-item",
    "incomplete",
    "version",
    "extra",
    "missing-field",
    "mismatch",
    "unassessed-findings",
    "not_assessed",
    "execution_error",
    "unknown",
    "outer-failed",
    "outer-unknown",
    "malformed-outer",
    "amendment",
    "approval",
    "interrupted",
    "aborted",
    "head",
    "request",
  ] as const)(
    "E2b typed initial-loop verdict blocks %s without repair or replay",
    async (mode) => {
      const f = fixture();
      let rawReceipt: OrchestrationWorkerReceipt | undefined;
      f.execute.mockImplementation(async (input) => {
        if (mode === "interrupted")
          throw new Error("Injected transport interruption");
        if (mode === "aborted") f.controller.abort();
        if (mode === "head") f.setRevision(revision(2));
        const findings =
          mode === "approval" ? ["APPROVAL_REQUIRED: Widen scope"] : [];
        const receipt = assessed(input, findings);
        const verdict = JSON.parse(receipt.artifact);
        if (
          [
            "not_assessed",
            "execution_error",
            "unknown",
            "unassessed-findings",
          ].includes(mode)
        ) {
          receipt.artifact = JSON.stringify({
            schemaVersion: 1,
            outcome: mode === "unassessed-findings" ? "not_assessed" : mode,
            envelopeDigest: verdict.envelopeDigest,
            reason: "Injected non-assessment",
          });
          if (mode === "unassessed-findings")
            receipt.findings = ["Contradiction"];
        } else {
          if (mode === "stale") verdict.envelopeDigest = digest("stale");
          if (mode === "stale-item")
            verdict.refutations = [
              { text: "Stale reference", envelopeDigest: digest("stale") },
            ];
          if (mode === "incomplete") verdict.coverage = "partial";
          if (mode === "version") verdict.schemaVersion = 2;
          if (mode === "extra") verdict.extra = true;
          if (mode === "missing-field") delete verdict.coverage;
          if (mode === "mismatch") receipt.findings = ["Outer-only finding"];
          receipt.artifact = JSON.stringify(verdict);
        }
        if (mode === "legacy-empty") receipt.artifact = "No findings";
        if (mode === "missing") receipt.artifact = "";
        if (mode === "truncated")
          receipt.artifact = receipt.artifact.slice(0, -1);
        if (mode === "oversized")
          receipt.artifact = " ".repeat(64_001) + receipt.artifact;
        if (mode === "fenced")
          receipt.artifact = "```json\n" + receipt.artifact + "\n```";
        if (mode === "trailing") receipt.artifact += "{}";
        if (mode === "duplicate")
          receipt.artifact = receipt.artifact.replace(
            '"schemaVersion":1',
            '"schemaVersion":2,"schemaVersion":1',
          );
        if (mode === "escaped-duplicate")
          receipt.artifact = receipt.artifact.replace(
            '"schemaVersion":1',
            '"schemaVersion":2,"\\u0073chemaVersion":1',
          );
        if (mode.startsWith("nested-"))
          receipt.artifact = receipt.artifact.replace(
            '"refutations":[]',
            `"refutations":[{"text":"first","${mode === "nested-duplicate" ? "text" : "\\u0074ext"}":"second","envelopeDigest":"${verdict.envelopeDigest}"}]`,
          );
        if (mode === "amendment") receipt.amendments = { plan: "Widen scope" };
        if (mode === "request") input.task.brief += " changed";
        rawReceipt =
          mode === "outer-failed"
            ? {
                kind: "failed",
                signature: "injected",
                evidence: "Known failure",
              }
            : mode === "outer-unknown"
              ? { kind: "unknown", reason: "Unknown execution" }
              : mode === "malformed-outer"
                ? ({ kind: "completed" } as OrchestrationWorkerReceipt)
                : receipt;
        return rawReceipt;
      });
      const expected = [
        "not_assessed",
        "execution_error",
        "outer-failed",
        "amendment",
        "approval",
      ].includes(mode)
        ? "failed"
        : "unknown";
      expect((await runNativeReviewLoop(f.options)).state).toBe(expected);
      const last = f.record().history.at(-1)!;
      expect(last.reviewContract).toMatchObject({ schemaVersion: 1 });
      if (last.receipt) {
        expect(last.receipt).toEqual(rawReceipt);
        expect(last.reviewVerdict).toMatchObject({
          outcome:
            mode === "outer-failed"
              ? "execution_error"
              : ["amendment", "approval", "head"].includes(mode)
                ? "assessed"
                : ["not_assessed", "execution_error"].includes(mode)
                  ? mode
                  : "unknown",
        });
      } else expect(last.state).toBe("reserved");
      await runNativeReviewLoop(f.options);
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.record().attempts).toBe(1);
    },
  );

  it.each(["fresh", "stale"] as const)(
    "E2b typed initial-loop verdict requires %s assessment after scoped repair",
    async (mode) => {
      const f = fixture();
      f.options.planRepairs = true;
      let first: OrchestrationWorkerReceipt;
      f.execute.mockImplementation(async (input) => {
        if (input.stage === "fix") f.setRevision(revision(2));
        if (input.stage !== "review") return completed();
        if (input.revision === revision(1)) {
          first = assessed(input, ["Concrete scoped defect"]);
          return first;
        }
        return mode === "stale" ? first : assessed(input);
      });
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: mode === "fresh" ? "clean" : "unknown",
        attempts: 2,
        revision: revision(2),
      });
      expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
        "review",
        "plan",
        "fix",
        "review",
      ]);
      expect(f.validate.mock.calls.map(([head]) => head)).toEqual([
        revision(1),
        revision(2),
      ]);
      await runNativeReviewLoop({ ...f.options, revision: revision(2) });
      expect(f.execute).toHaveBeenCalledTimes(4);
    },
  );

  it.each([
    "contract-missing",
    "contract-null",
    "contract-extra",
    "contract-stale",
    "verdict-missing",
    "verdict-null",
    "verdict-stale",
    "raw",
    "raw-stale",
    "raw-oversized",
    "outer-findings",
    "amendments",
    "revision",
    "binding",
    "resulting-revision",
    "terminal-unmarked",
  ] as const)(
    "E2b typed initial-loop verdict refuses retained marked clean %s",
    async (mode) => {
      const f = fixture();
      expect((await runNativeReviewLoop(f.options)).state).toBe("clean");
      const record = f.record();
      const last = record.history.at(-1)!;
      const contract = last.reviewContract as {
        schemaVersion: number;
        envelopeDigest: string;
      };
      if (mode === "contract-missing") delete last.reviewContract;
      if (mode === "contract-null") last.reviewContract = null;
      if (mode === "contract-extra")
        last.reviewContract = { ...contract, extra: true };
      if (mode === "contract-stale") contract.envelopeDigest = digest("other");
      if (mode === "verdict-missing") delete last.reviewVerdict;
      if (mode === "verdict-null") last.reviewVerdict = null;
      if (mode === "verdict-stale") last.reviewVerdict = { outcome: "unknown" };
      if (last.receipt?.kind !== "completed")
        throw new Error("Expected completed review");
      if (mode === "raw") last.receipt.artifact = "Legacy prose";
      if (mode === "raw-stale")
        last.receipt.artifact = last.receipt.artifact.replaceAll(
          contract.envelopeDigest,
          digest("stale"),
        );
      if (mode === "raw-oversized")
        last.receipt.artifact = " ".repeat(64_001) + last.receipt.artifact;
      if (mode === "outer-findings")
        last.receipt.findings = ["Injected contradiction"];
      if (mode === "amendments") last.receipt.amendments = { plan: "Widen" };
      if (mode === "revision") last.revision = revision(2);
      if (mode === "binding") last.bindingDigest = digest("different binding");
      if (mode === "resulting-revision") delete last.resultingRevision;
      if (mode === "terminal-unmarked") {
        record.history.push({ ...last, invocation: "unmarked-terminal" });
        delete record.history.at(-1)!.reviewContract;
        delete record.history.at(-1)!.reviewVerdict;
      }
      f.replace(record);
      expect(hasCleanInitialReviewEvidence(f.record())).toBe(false);
      expect((await runNativeReviewLoop(f.options)).state).toBe("unknown");
      await runNativeReviewLoop(f.options);
      expect(f.execute).toHaveBeenCalledOnce();
    },
  );

  it("E2b typed initial-loop verdict leaves marked reservation-only restart nonreplayable", async () => {
    const f = fixture();
    f.onStage.mockImplementation(async () => {
      throw new Error("Stop after reservation");
    });
    expect((await runNativeReviewLoop(f.options)).state).toBe("unknown");
    expect(f.record().history[0]).toMatchObject({
      state: "reserved",
      reviewContract: { schemaVersion: 1 },
    });
    expect(f.execute).not.toHaveBeenCalled();
    f.onStage.mockResolvedValue(undefined);
    await runNativeReviewLoop(f.options);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["rejected", "unacknowledged"] as const)(
    "E2b typed initial-loop verdict holds %s receipt CAS without replay",
    async (mode) => {
      const f = fixture();
      f.options.store = {
        read: f.store.read,
        compareAndSwap: (...args) => {
          const record = args[2] as NativeReviewRecord;
          if (record.history.at(-1)?.receipt) {
            if (mode === "rejected") return false;
            f.store.compareAndSwap(...args);
            throw new Error("Injected lost result acknowledgement");
          }
          return f.store.compareAndSwap(...args);
        },
      };
      expect((await runNativeReviewLoop(f.options)).state).toBe("unknown");
      f.options.store = f.store;
      expect((await runNativeReviewLoop(f.options)).state).toBe("unknown");
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.record().attempts).toBe(1);
      if (mode === "unacknowledged")
        expect(f.record().history.at(-1)!.reviewVerdict).toMatchObject({
          outcome: "assessed",
        });
      else expect(f.record().history.at(-1)!.state).toBe("reserved");
    },
  );

  it("initial-review evidence binds the actual request before durable reservation with minimal validation", async () => {
    const f = fixture();
    f.validate.mockResolvedValue({
      state: "passed",
      evaluatedScope: 3,
      checks: [{ state: "passed" }],
    });
    expect((await runNativeReviewLoop(f.options)).state).toBe("clean");
    const input = f.execute.mock.calls[0]![0];
    const { evidenceBinding, reviewContract, ...wrapper } = JSON.parse(
      input.artifacts.verify!,
    );
    const preBinding = structuredClone(input);
    preBinding.artifacts.verify = JSON.stringify(wrapper);
    expect(reviewContract).toEqual({
      schemaVersion: 1,
      envelopeDigest: digest(evidenceBinding),
    });
    expect(evidenceBinding).toMatchObject({
      schemaVersion: 1,
      producer: "initial-review",
      invocation: input.invocation,
      intent: input.intent,
      revision: revision(1),
      baseRevision: revision(0),
      binding: f.record().binding,
      bindingDigest: f.record().bindingDigest,
      initialRevision: revision(1),
      attempt: 1,
      approvedArtifactsDigest: digest(f.options.request.artifacts),
      originalImplementationInvocation: f.options.request.invocation,
      originalImplementationRequestDigest: digest(f.options.request),
      preBindingRequestDigest: digest(preBinding),
      artifactsDigest: digest(preBinding.artifacts),
      contractsDigest: digest(input.contracts),
      validationDigest: digest(wrapper.validation),
      validation: {
        revision: null,
        configurationRevision: null,
        commandsDigest: null,
        checks: [
          {
            name: null,
            state: "passed",
            exitCode: null,
            evaluatedScope: null,
            stdoutDigest: null,
            stderrDigest: null,
          },
        ],
      },
      sourceTimestamp: null,
      trust: "trusted-local",
      backendAttested: false,
    });
    expect(input.task.baseBranch).toBe("main");
    expect(f.record().history[0]!.requestDigest).toBe(digest(input));
    expect(input.intent).toBe(
      digest({
        bindingDigest: f.record().bindingDigest,
        revision: revision(1),
        attempt: 1,
        stage: "review",
        validation: wrapper.validation,
        findings: [],
      }),
    );
  });

  it.each([
    { revision: revision(2) },
    { configurationRevision: 8 },
    { checks: [{ state: "passed", evaluatedScope: 2 }] },
    { commandsDigest: "malformed" },
    { checks: [{ state: "passed", exitCode: 1 }] },
  ])(
    "initial-review evidence blocks contradictory available validation before review reservation: %j",
    async (metadata) => {
      const f = fixture();
      f.validate.mockResolvedValue({ ...positive, ...metadata });
      expect((await runNativeReviewLoop(f.options)).state).not.toBe("clean");
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.record().history).toEqual([]);
      await runNativeReviewLoop(f.options);
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it("initial-review evidence detects mutation of the final bound dispatched request", async () => {
    const f = fixture();
    f.execute.mockImplementation(async (input) => {
      input.artifacts.verify = JSON.stringify({
        ...JSON.parse(input.artifacts.verify!),
        evidenceBinding: { permission: "clean" },
      });
      return completed();
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
      evidence: expect.stringContaining("request binding changed"),
    });
    expect(f.record().history[0]!.state).toBe("reserved");
    await runNativeReviewLoop(f.options);
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it.each(["clean", "unknown"] as const)(
    "initial-review evidence preserves legacy %s records without backfill or replay",
    async (state) => {
      const f = fixture();
      await runNativeReviewLoop(f.options);
      const legacy = f.record();
      for (const entry of legacy.history) {
        delete entry.reviewContract;
        delete entry.reviewVerdict;
        if (entry.receipt?.kind === "completed") entry.receipt = completed();
      }
      legacy.state = state;
      legacy.history[0]!.requestDigest = digest(
        "legacy request without envelope",
      );
      if (state === "unknown") {
        legacy.blockedNotified = true;
        legacy.history[0]!.state = "reserved";
        delete legacy.history[0]!.receipt;
        delete legacy.history[0]!.resultingRevision;
      }
      f.replace(legacy);
      f.execute.mockClear();
      f.validate.mockClear();
      expect((await runNativeReviewLoop(f.options)).state).toBe(state);
      expect(f.record()).toEqual(legacy);
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.validate).not.toHaveBeenCalled();
    },
  );

  const interruptedRepair = async () => {
    const f = fixture();
    f.options.repairValidation = true;
    f.options.planRepairs = true;
    f.validate.mockImplementation(async (current) =>
      current === revision(1)
        ? {
            state: "failed",
            evaluatedScope: 3,
            checks: [{ name: "host-unit", state: "failed" }],
            diagnostic: "FAIL fixture reconciliation",
          }
        : positive,
    );
    f.onStage.mockImplementation(async (event) => {
      if (event.stage === "implementing")
        throw new Error("Fixture stopped before repair admission");
    });
    expect((await runNativeReviewLoop(f.options)).state).toBe("unknown");
    expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
      "plan",
    ]);
    f.replace({ ...f.record(), deadline: Date.now() - 1 });
    const before = f.record();
    const pending = expiredUnadmittedNativeFix(before)!;
    expect(pending.stage).toBe("fix");
    f.options.resumeUnadmittedFix = {
      recordDigest: digest(before),
      invocation: pending.invocation,
      proofDigest: digest("Host fixture proved fenced pre-admission absence"),
    };
    f.onStage.mockResolvedValue(undefined);
    f.execute.mockClear();
    f.execute.mockImplementation(async (input) => {
      if (input.stage === "fix") {
        expect(input.failures.join("\n")).toContain("Scoped repair plan:");
        f.setRevision(revision(2));
      }
      return assessed(input);
    });
    return { ...f, before };
  };
  it("rearms only the proved unadmitted fix with an audited bounded window and no plan replay", async () => {
    const f = await interruptedRepair();
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "clean",
      revision: revision(2),
      attempts: 2,
    });
    expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
      "fix",
      "review",
    ]);
    const after = f.record();
    expect(after.history.slice(0, f.before.history.length)).toEqual(
      f.before.history,
    );
    expect(after.executionWindows).toEqual([
      expect.objectContaining({
        previousDeadline: f.before.deadline,
        deadline: after.deadline,
        invocation: f.before.history.at(-1)!.invocation,
      }),
    ]);
    expect(after.deadline).toBeLessThanOrEqual(
      Date.now() + f.options.timeoutMs,
    );
    expect(after.history.at(-2)!.invocation).not.toBe(
      f.before.history.at(-1)!.invocation,
    );
  });
  it("never extends the window again after a crash committing rearm before execution", async () => {
    const f = await interruptedRepair();
    f.options.store = {
      read: f.store.read,
      compareAndSwap: (...args) => {
        const written = f.store.compareAndSwap(...args);
        if (written) throw new Error("Fixture crash after durable rearm");
        return false;
      },
    };
    await expect(runNativeReviewLoop(f.options)).rejects.toThrow(
      "Fixture crash",
    );
    const retained = f.record();
    expect(retained.executionWindows).toHaveLength(1);
    expect(
      expiredUnadmittedNativeFix(retained, retained.deadline + 1),
    ).toBeNull();
    f.options.store = f.store;
    await expect(runNativeReviewLoop(f.options)).rejects.toThrow(
      "continuation proof changed",
    );
    expect(f.record()).toEqual(retained);
    expect(f.execute).not.toHaveBeenCalled();
  });
  it("fences competing rearm CAS owners before any second repair dispatch", async () => {
    const f = await interruptedRepair();
    const key = nativeReviewKey(f.options.namespace, f.options.runKey);
    const snapshot = f.store.read(key);
    f.options.store = {
      read: vi
        .fn(f.store.read)
        .mockReturnValueOnce(snapshot)
        .mockReturnValueOnce(snapshot),
      compareAndSwap: f.store.compareAndSwap,
    };
    const results = await Promise.allSettled([
      runNativeReviewLoop(f.options),
      runNativeReviewLoop(f.options),
    ]);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
      "fix",
      "review",
    ]);
    expect(f.record().executionWindows).toHaveLength(1);
  });
  it.each(["receipt", "unexpired", "completed-plan", "binding"] as const)(
    "rejects ambiguous or changed repair continuation: %s",
    async (mode) => {
      const f = await interruptedRepair();
      const changed = f.record();
      if (mode === "receipt") changed.history.at(-1)!.receipt = completed();
      if (mode === "unexpired") changed.deadline = Date.now() + 30_000;
      if (mode === "completed-plan") changed.history.at(-2)!.state = "unknown";
      if (mode === "binding") changed.binding.configurationRevision++;
      f.replace(changed);
      f.options.resumeUnadmittedFix!.recordDigest = digest(changed);
      await expect(runNativeReviewLoop(f.options)).rejects.toThrow(
        "continuation proof changed",
      );
      expect(f.record()).toEqual(changed);
      expect(f.execute).not.toHaveBeenCalled();
    },
  );
  it("plans and repairs known failing acceptance before invoking the separate reviewer", async () => {
    const f = fixture();
    f.options.repairValidation = true;
    f.options.planRepairs = true;
    f.validate.mockImplementation(async (current) =>
      current === revision(1)
        ? {
            state: "failed",
            evaluatedScope: 3,
            checks: [{ name: "host-unit", state: "failed" }],
            diagnostic: "FAIL original reservation must reconcile after drift",
          }
        : positive,
    );
    f.execute.mockImplementation(async (input) => {
      if (input.stage === "fix") f.setRevision(revision(2));
      if (input.stage === "plan" || input.stage === "fix") {
        expect(input.failures.join("\n")).toContain(
          "original reservation must reconcile after drift",
        );
        expect(JSON.parse(input.artifacts.verify!)).not.toHaveProperty(
          "evidenceBinding",
        );
      }
      if (input.stage === "review") {
        expect(JSON.parse(input.artifacts.verify!)).toMatchObject({
          validation: { state: "passed" },
          evidenceBinding: {
            producer: "initial-review",
            revision: revision(2),
            initialRevision: revision(1),
            attempt: 2,
          },
        });
      }
      return assessed(input);
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "clean",
      attempts: 2,
      revision: revision(2),
    });
    expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
      "plan",
      "fix",
      "review",
    ]);
    expect(f.onStage.mock.calls[0]?.[0]).toMatchObject({
      stage: "planning",
      findingsSource: "host-validation",
    });
    expect(f.onStage.mock.calls.at(-1)?.[0]).toMatchObject({
      stage: "reviewing",
      findingsSource: "review",
    });
    await runNativeReviewLoop({ ...f.options, revision: revision(2) });
    expect(f.execute).toHaveBeenCalledTimes(3);
  });
  it("stops a repeated host acceptance failure without invoking the reviewer or another repair", async () => {
    const f = fixture();
    f.options.repairValidation = true;
    f.options.planRepairs = true;
    f.validate.mockResolvedValue({
      state: "failed",
      evaluatedScope: 3,
      checks: [{ name: "host-unit", state: "failed" }],
      diagnostic: "FAIL original reservation must reconcile",
    });
    f.execute.mockImplementation(async (input) => {
      if (input.stage === "fix") f.setRevision(revision(2));
      return completed();
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "failed",
      evidence: expect.stringContaining("repeated host validation"),
    });
    expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
      "plan",
      "fix",
    ]);
  });
  it.each([
    {
      state: "unknown",
      evaluatedScope: 3,
      checks: [{ state: "failed" }],
      diagnostic: "Unavailable",
    },
    {
      state: "failed",
      evaluatedScope: 0,
      checks: [{ state: "failed" }],
      diagnostic: "No tests",
    },
    {
      state: "failed",
      evaluatedScope: 3,
      checks: [{ state: "unknown" }],
      diagnostic: "Unknown check",
    },
    { state: "failed", evaluatedScope: 3, checks: [{ state: "failed" }] },
  ] as const)(
    "never repairs unproved or unactionable validation $diagnostic",
    async (validation) => {
      const f = fixture();
      f.options.repairValidation = true;
      f.validate.mockResolvedValue(
        structuredClone({ ...validation, checks: [...validation.checks] }),
      );
      expect((await runNativeReviewLoop(f.options)).state).not.toBe("clean");
      expect(f.execute).not.toHaveBeenCalled();
    },
  );
  it("plans a scoped repair before the next implementation and separate review without replacing approval", async () => {
    const f = fixture();
    f.options.planRepairs = true;
    f.options.readModelObservation = ({ stage }) => ({
      source: "copilot-session-usage",
      sessionId: randomUUID(),
      sessionDigest: digest(stage),
      models: [stage === "fix" ? "gpt-6-luna" : "claude-opus-5.5"],
      family: stage === "fix" ? "gpt" : "claude",
    });
    let reviews = 0;
    f.execute.mockImplementation(async (input) => {
      expect(input.artifacts.plan).toBe(f.options.request.artifacts.plan);
      if (input.stage === "review")
        return assessed(
          input,
          ++reviews === 1 ? ["Handle the actual edge case"] : [],
        );
      if (input.stage === "plan") {
        expect(input.failures).toContain("Handle the actual edge case");
        return {
          ...completed(),
          artifact: "Add the missing guard and its focused regression",
        };
      }
      expect(input.stage).toBe("fix");
      expect(input.failures).toContain(
        "Scoped repair plan: Add the missing guard and its focused regression",
      );
      f.setRevision(revision(2));
      return completed();
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "clean",
      attempts: 2,
    });
    expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
      "review",
      "plan",
      "fix",
      "review",
    ]);
    expect(f.record().history.map((entry) => entry.stage)).toEqual([
      "review",
      "plan",
      "fix",
      "review",
    ]);
    const [first, , fix, second] = f.record().history;
    expect(readNativeReviewModelDiversity(f.store, first!)).toMatchObject({
      implementerInvocation: f.options.request.invocation,
      relationship: "same-family",
    });
    expect(readNativeReviewModelDiversity(f.store, second!)).toMatchObject({
      implementerInvocation: fix?.invocation,
      relationship: "different-family",
    });
  });
  it("never implements a repair plan that widens the approved plan", async () => {
    const f = fixture();
    f.options.planRepairs = true;
    f.execute.mockImplementation(async (input) =>
      input.stage === "review"
        ? assessed(input, ["Actual problem"])
        : {
            ...completed(),
            amendments: { plan: "Widen authorization" },
          },
    );
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "failed",
      evidence: "Approved plan/scope expansion requires new user approval",
    });
    expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
      "review",
      "plan",
    ]);
  });
  it("reserves a separate exact review invocation only after positive host validation", async () => {
    const f = fixture();
    f.execute.mockImplementation(async (input, signal) => {
      expect(f.validate).toHaveBeenCalledWith(revision(1), signal);
      expect(input.stage).toBe("review");
      expect(input.invocation).not.toBe(f.options.request.invocation);
      expect(input.intent).not.toBe(f.options.request.intent);
      const reservation = f.record().history.at(-1)!;
      expect(reservation).toMatchObject({
        state: "reserved",
        invocation: input.invocation,
        requestDigest: digest(input),
        revision: revision(1),
        bindingDigest: f.record().bindingDigest,
      });
      expect(JSON.parse(input.artifacts.verify!)).toMatchObject({
        revision: revision(1),
        validation: positive,
        approvedArtifacts: f.options.request.artifacts,
        originalImplementationInvocation: f.options.request.invocation,
        backendAttested: false,
      });
      return assessed(input);
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "clean",
      revision: revision(1),
      findings: [],
      attempts: 1,
    });
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.record()).toMatchObject({
      state: "clean",
      trust: "trusted-local",
      backendAttested: false,
      maxIterations: 10,
      history: [
        expect.objectContaining({
          state: "completed",
          receipt: assessed(f.execute.mock.calls[0]![0]),
        }),
      ],
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "clean",
    });
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("fixes findings within the original scopes then validates the new commit before fresh review", async () => {
    const f = fixture();
    const original = structuredClone(f.options.request);
    f.execute.mockImplementation(async (input) => {
      if (input.stage === "fix") {
        expect(input.failures).toEqual(["Handle empty input in src/value.ts"]);
        expect(f.record().attempts).toBe(2);
        f.setRevision(revision(2));
        return completed();
      }
      return assessed(
        input,
        input.revision === revision(1)
          ? ["Handle empty input in src/value.ts"]
          : [],
      );
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "clean",
      revision: revision(2),
      findings: [],
      attempts: 2,
    });
    const requests = f.execute.mock.calls.map(([input]) => input);
    expect(requests.map((input) => [input.stage, input.revision])).toEqual([
      ["review", revision(1)],
      ["fix", revision(1)],
      ["review", revision(2)],
    ]);
    expect(new Set(requests.map((input) => input.invocation)).size).toBe(3);
    for (const input of requests) {
      expect(input.task).toEqual({
        ...original.task,
        brief:
          input.stage === "review"
            ? expect.stringContaining(original.task.brief)
            : original.task.brief,
      });
      if (input.stage === "review")
        expect(input.task.brief).toContain("APPROVAL_REQUIRED:");
      expect(input.project).toEqual(original.project);
      expect(input.baseRevision).toBe(original.baseRevision);
      expect(input.contracts).toEqual(original.contracts);
      for (const stage of ["specify", "plan", "decompose"] as const)
        expect(input.artifacts[stage]).toBe(original.artifacts[stage]);
    }
    expect(f.options.request).toEqual(original);
    expect(f.validate.mock.calls.map(([sha]) => sha)).toEqual([
      revision(1),
      revision(2),
    ]);
    expect(f.onStage).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "reviewing",
        findings: ["Handle empty input in src/value.ts"],
      }),
    );
    expect(f.record().history.map((entry) => entry.resultingRevision)).toEqual([
      revision(1),
      revision(2),
      revision(2),
    ]);
    expect(
      await runNativeReviewLoop({ ...f.options, revision: revision(2) }),
    ).toMatchObject({ state: "clean", attempts: 2 });
    expect(f.execute).toHaveBeenCalledTimes(3);
  });

  it.each([
    { kind: "failed", signature: "review-failed", evidence: "Reviewer failed" },
    { kind: "unknown", reason: "Reviewer outcome uncertain" },
  ] as const)(
    "blocks a $kind reviewer and never replays after reopen",
    async (receipt) => {
      const f = fixture();
      f.execute.mockResolvedValue(receipt);
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: receipt.kind,
      });
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: receipt.kind,
      });
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.record().history[0]?.receipt).toEqual(receipt);
      expect(
        f.onStage.mock.calls.filter(([event]) => event.stage === "blocked"),
      ).toHaveLength(1);
    },
  );

  it("holds interrupted running reservations on reopen without a new model launch", async () => {
    const f = fixture();
    await runNativeReviewLoop(f.options);
    const reserved = f.record();
    reserved.state = "running";
    reserved.history[0]!.state = "reserved";
    delete reserved.history[0]!.receipt;
    f.replace(reserved);
    f.execute.mockClear();
    const deadline = reserved.deadline;
    expect(
      await runNativeReviewLoop({ ...f.options, timeoutMs: 3_600_000 }),
    ).toMatchObject({
      state: "unknown",
      attempts: 1,
      evidence: expect.stringContaining("no replay"),
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
    });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.record().deadline).toBe(deadline);
    expect(f.record().history[0]!.state).toBe("reserved");
  });

  it.each(["failed", "unknown"] as const)(
    "blocks a %s fix and retains the findings",
    async (kind) => {
      const f = fixture();
      f.execute.mockImplementationOnce(async (input) =>
        assessed(input, ["Concrete actionable finding"]),
      );

      f.execute.mockResolvedValueOnce(
        kind === "failed"
          ? {
              kind,
              signature: "fix-failed",
              evidence: "Fix could not complete",
            }
          : { kind, reason: "Fix outcome uncertain" },
      );
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: kind,
        attempts: 2,
        findings: ["Concrete actionable finding"],
      });
      await runNativeReviewLoop(f.options);
      expect(f.execute).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["specify", "plan", "decompose"] as const)(
    "blocks fix %s amendments before further validation or review",
    async (stage) => {
      const f = fixture();
      const original = structuredClone(f.options.request);
      const amended = {
        kind: "completed" as const,
        artifact: "Proposed expansion",
        contracts: {},
        findings: [],
        amendments: { [stage]: "Requires an expanded approved artifact" },
      };
      f.execute.mockImplementationOnce(async (input) =>
        assessed(input, ["Concrete actionable finding"]),
      );
      f.execute.mockImplementationOnce(async (input) => {
        expect(input.task).toEqual(original.task);
        expect(input.artifacts.plan).toBe(original.artifacts.plan);
        f.setRevision(revision(2));
        return amended;
      });
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: "failed",
        attempts: 2,
        findings: ["Concrete actionable finding"],
        evidence: "Approved plan/scope expansion requires new user approval",
      });
      expect(f.record().history.at(-1)?.receipt).toEqual(amended);
      expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
        "review",
        "fix",
      ]);
      expect(f.validate).toHaveBeenCalledOnce();
      expect(f.options.request).toEqual(original);
      await runNativeReviewLoop(f.options);
      expect(f.execute).toHaveBeenCalledTimes(2);
      expect(
        f.onStage.mock.calls.filter(([event]) => event.stage === "blocked"),
      ).toHaveLength(1);
    },
  );

  it("blocks explicit approval-required reviewer findings before invoking fix", async () => {
    const f = fixture();
    const original = structuredClone(f.options.request);
    const finding =
      "APPROVAL_REQUIRED: Fix requires changing the approved plan and another task's scope";
    f.execute.mockImplementation(async (input) => assessed(input, [finding]));
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "failed",
      attempts: 1,
      findings: [finding],
      evidence: "Approved plan/scope expansion requires new user approval",
    });
    expect(f.execute).toHaveBeenCalledOnce();
    const reviewed = f.execute.mock.calls[0]![0];
    expect(reviewed.task.brief).toContain("APPROVAL_REQUIRED:");
    expect(reviewed.task.scopes).toEqual(original.task.scopes);
    expect(reviewed.artifacts.plan).toBe(original.artifacts.plan);
    expect(f.options.request).toEqual(original);
    expect(f.onStage).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "blocked",
        reason: "Approved plan/scope expansion requires new user approval",
        findings: [finding],
      }),
    );
    await runNativeReviewLoop(f.options);
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("blocks reviewer amendments with the same explicit user-approval reason", async () => {
    const f = fixture();
    f.execute.mockResolvedValue({
      kind: "completed",
      artifact: "Review proposes plan changes",
      contracts: {},
      findings: ["Expanded plan is needed"],
      amendments: { plan: "Expanded plan proposal" },
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "failed",
      findings: ["Expanded plan is needed"],
      evidence: "Approved plan/scope expansion requires new user approval",
    });
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it.each([
    null,
    { ...positive, state: "unknown" },
    { ...positive, evaluatedScope: 0 },
    { ...positive, checks: [] },
  ])(
    "requires positive nonzero initial local validation (%j)",
    async (validation) => {
      const f = fixture();
      f.validate.mockResolvedValue(validation);
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: "unknown",
      });
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it("requires positive validation again after a fix before the next reviewer", async () => {
    const f = fixture();
    f.validate
      .mockResolvedValueOnce(positive)
      .mockResolvedValueOnce({ ...positive, evaluatedScope: 0 });
    f.execute.mockImplementation(async (input) => {
      if (input.stage === "fix") f.setRevision(revision(2));
      return assessed(input, ["Concrete actionable finding"]);
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
      revision: revision(2),
      findings: ["Concrete actionable finding"],
    });
    expect(f.execute.mock.calls.map(([input]) => input.stage)).toEqual([
      "review",
      "fix",
    ]);
  });

  it("rejects a stale initial commit without invoking a reviewer", async () => {
    const f = fixture();
    f.setRevision(revision(2));
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
      evidence: expect.stringContaining("commit changed"),
    });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("rejects a reviewer that edits the actual branch even with a clean receipt", async () => {
    const f = fixture();
    f.execute.mockImplementation(async (input) => {
      f.setRevision(revision(2));
      return assessed(input);
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
      evidence: expect.stringContaining("editing reviewer rejected"),
    });
    expect(f.record().history[0]).toMatchObject({
      state: "completed",
      resultingRevision: revision(2),
      receipt: assessed(f.execute.mock.calls[0]![0]),
    });
    await runNativeReviewLoop(f.options);
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "never reuses clean verdicts after commit changes (updated caller: %s)",
    async (updated) => {
      const f = fixture();
      await runNativeReviewLoop(f.options);
      f.setRevision(revision(2));
      const outcome = await runNativeReviewLoop({
        ...f.options,
        revision: updated ? revision(2) : revision(1),
      });
      expect(outcome.state).not.toBe("clean");
      expect(f.execute).toHaveBeenCalledOnce();
    },
  );

  it("exhausts the default ten total implementations without an eleventh or replay", async () => {
    const f = fixture();
    let implementations = 1;
    f.execute.mockImplementation(async (input) => {
      if (input.stage === "fix") {
        implementations++;
        f.setRevision(revision(implementations));
        return completed();
      }
      return assessed(input, [
        `Actual finding at implementation ${implementations}`,
      ]);
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "exhausted",
      attempts: 10,
      revision: revision(10),
      findings: ["Actual finding at implementation 10"],
      evidence: expect.stringContaining(
        "Iteration limit reached (10); remaining findings require human input.",
      ),
    });
    expect(implementations).toBe(10);
    expect(
      f.execute.mock.calls.filter(([input]) => input.stage === "review"),
    ).toHaveLength(10);
    expect(
      f.execute.mock.calls.filter(([input]) => input.stage === "fix"),
    ).toHaveLength(9);
    expect(f.record().history).toHaveLength(19);
    expect(
      await runNativeReviewLoop({ ...f.options, revision: revision(10) }),
    ).toMatchObject({
      state: "exhausted",
      attempts: 10,
      findings: ["Actual finding at implementation 10"],
    });
    expect(implementations).toBe(10);
    expect(
      f.onStage.mock.calls.filter(([event]) => event.stage === "blocked"),
    ).toHaveLength(1);
    expect(f.onStage).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "blocked",
        reason: expect.stringContaining(
          "Iteration limit reached (10); remaining findings require human input.",
        ),
        findings: ["Actual finding at implementation 10"],
      }),
    );
  });

  it.each([1, 2, 11])(
    "honors an explicit %i iteration cap",
    async (maxIterations) => {
      const f = fixture();
      let implementations = 1;
      f.execute.mockImplementation(async (input) => {
        if (input.stage === "fix") f.setRevision(revision(++implementations));
        return assessed(input, ["Unresolved concrete finding"]);
      });
      expect(
        await runNativeReviewLoop({ ...f.options, maxIterations }),
      ).toMatchObject({ state: "exhausted", attempts: maxIterations });
      expect(implementations).toBe(maxIterations);
      expect(f.record().history).toHaveLength(2 * maxIterations - 1);
    },
  );

  it.each([0, -1, 1.5, 101, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects a non-integer/out-of-range iteration cap %s before reservation",
    async (maxIterations) => {
      const f = fixture();
      await expect(
        runNativeReviewLoop({ ...f.options, maxIterations }),
      ).rejects.toThrow();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.record()).toBeNull();
    },
  );

  it("does not interpret null iteration configuration as the default budget", async () => {
    const f = fixture();
    await expect(
      runNativeReviewLoop({
        ...f.options,
        maxIterations: null as unknown as number,
      }),
    ).rejects.toThrow();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.record()).toBeNull();
  });

  it.each(["proposal", "configuration", "source", "plan", "budget"] as const)(
    "retains the stable run count and fails closed on changed %s binding",
    async (change) => {
      const f = fixture();
      const options = { ...f.options, maxIterations: 1 };
      f.execute.mockImplementation(async (input) =>
        assessed(input, ["Actual retained finding"]),
      );
      await runNativeReviewLoop(options);
      const first = f.record();
      const changed = structuredClone(f.options.request);
      changed.artifacts.plan = "Different plan";
      const updated = {
        ...options,
        ...(change === "proposal"
          ? { proposalId: "proposal-two", proposalDigest: digest("two") }
          : {}),
        ...(change === "configuration" ? { configurationRevision: 8 } : {}),
        ...(change === "source" ? { sourceRevision: "source-two" } : {}),
        ...(change === "plan" ? { request: changed } : {}),
        ...(change === "budget" ? { maxIterations: 10 } : {}),
      };
      expect(await runNativeReviewLoop(updated)).toMatchObject({
        state: "failed",
        attempts: 1,
        findings: ["Actual retained finding"],
        evidence: expect.stringContaining("cannot reset"),
      });
      expect(f.record().binding).toEqual(first.binding);
      expect(f.record().deadline).toBe(first.deadline);
      expect(f.record().maxIterations).toBe(1);
      expect(f.execute).toHaveBeenCalledOnce();
    },
  );

  it("allows only a separately identified host run to allocate a new budget", async () => {
    const f = fixture();
    f.execute.mockImplementation(async (input) =>
      assessed(input, ["Actual finding"]),
    );
    await runNativeReviewLoop({ ...f.options, maxIterations: 1 });
    f.execute.mockImplementation(async (input) => assessed(input));
    expect(
      await runNativeReviewLoop({
        ...f.options,
        runKey: "explicit-new-host-run",
      }),
    ).toMatchObject({ state: "clean", attempts: 1 });
    expect(f.record()).toMatchObject({ state: "exhausted", attempts: 1 });
  });

  it("enforces the persisted wall-clock deadline without expanding time budgets", async () => {
    const f = fixture();
    const now = vi.spyOn(Date, "now");
    let time = Date.now();
    now.mockImplementation(() => time);
    f.execute.mockImplementation(async () => {
      time += 30_001;
      return completed(["Deadline finding"]);
    });
    try {
      expect(await runNativeReviewLoop(f.options)).toMatchObject({
        state: "unknown",
        evidence: expect.stringContaining("deadline"),
      });
      const deadline = f.record().deadline;
      await runNativeReviewLoop({ ...f.options, timeoutMs: 3_600_000 });
      expect(f.record().deadline).toBe(deadline);
      expect(f.execute).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  });

  it("bounds a nonsettling reviewer, propagates abort, and holds its unknown reservation", async () => {
    const f = fixture();
    let passedSignal: AbortSignal | undefined;
    f.execute.mockImplementation(async (_input, signal) => {
      passedSignal = signal;
      return new Promise(() => {});
    });
    expect(
      await runNativeReviewLoop({ ...f.options, timeoutMs: 40 }),
    ).toMatchObject({ state: "unknown", attempts: 1 });
    expect(passedSignal?.aborted).toBe(true);
    expect(f.record().history[0]?.state).toBe("reserved");
    await runNativeReviewLoop(f.options);
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("never launches on an already-aborted inherited signal", async () => {
    const f = fixture();
    f.controller.abort();
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
    });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("persists reviewer receipt before reporting findings and never replays on callback failure", async () => {
    const f = fixture();
    f.execute.mockImplementation(async (input) =>
      assessed(input, ["Finding worth posting"]),
    );
    f.onStage.mockImplementation(async (event) => {
      if (event.stage === "reviewing" && event.findings.length) {
        expect(f.record().history[0]!.receipt).toEqual(
          assessed(f.execute.mock.calls[0]![0], ["Finding worth posting"]),
        );
        throw new Error("Comment write failed");
      }
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
      findings: ["Finding worth posting"],
      evidence: expect.stringContaining("Comment write failed"),
    });
    await runNativeReviewLoop(f.options);
    expect(f.execute).toHaveBeenCalledOnce();
    expect(
      f.onStage.mock.calls.filter(([event]) => event.stage === "blocked"),
    ).toHaveLength(1);
  });

  it("keeps a failed blocked callback explicit and at-most-once across reopen", async () => {
    const f = fixture();
    f.execute.mockResolvedValue({
      kind: "failed",
      signature: "review",
      evidence: "Failure",
    });
    f.onStage.mockImplementation(async (event) => {
      if (event.stage === "blocked") throw new Error("Labels unavailable");
    });
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
      evidence: expect.stringContaining("blocked notification failed"),
    });
    await runNativeReviewLoop(f.options);
    expect(
      f.onStage.mock.calls.filter(([event]) => event.stage === "blocked"),
    ).toHaveLength(1);
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("does not turn a rejected or malformed reviewer response into success", async () => {
    const f = fixture();
    f.execute.mockRejectedValue(new Error("Transport failed"));
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
    });
    await runNativeReviewLoop(f.options);
    expect(f.execute).toHaveBeenCalledOnce();
    const malformed = fixture();
    malformed.execute.mockResolvedValue({
      kind: "completed",
    } as OrchestrationWorkerReceipt);
    expect(await runNativeReviewLoop(malformed.options)).toMatchObject({
      state: "unknown",
    });
  });

  it("refuses a lost reservation CAS without invoking a model", async () => {
    const f = fixture();
    vi.spyOn(f.store, "compareAndSwap").mockReturnValue(false);
    expect(await runNativeReviewLoop(f.options)).toMatchObject({
      state: "unknown",
    });
    expect(f.execute).not.toHaveBeenCalled();
  });
});
