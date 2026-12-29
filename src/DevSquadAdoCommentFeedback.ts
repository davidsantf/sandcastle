import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  recoverDevSquadAdoPhase,
  snapshotDevSquadSandcastleRunConfig,
} from "./DevSquadAdoPhaseRunner.js";
import { runDevSquadAdoPhaseStep } from "./DevSquadAdoPhaseStep.js";
import { runDevSquadAdoHumanControl } from "./DevSquadAdoHumanControl.js";
import { gateHash } from "./DevSquadAdoDesignApprovalHistory.js";
import { inspectDesignGateRecord } from "./DevSquadAdoDesignApprovalValidation.js";
import { PhaseLifecycle } from "./DevSquadAdoPhaseLifecycle.js";
import {
  buildCommentFeedbackPhase,
  CommentFeedbackFault,
  commentFeedbackEqual,
  commentFeedbackInput,
  commentFeedbackRecoveryInput,
  verifyCommentFeedbackSource,
} from "./DevSquadAdoCommentFeedbackProtocol.js";
import {
  PhaseFault,
  phaseCopy,
  phaseFields,
  phaseInput,
  phaseText,
  retainedReworkReferences,
} from "./DevSquadAdoPhaseProtocol.js";
import {
  exactFeedbackControl,
  feedbackControlStatusAllowed,
  isFeedbackRoutePhase,
  parseFeedbackPhaseCommand,
  routeDevSquadAdoFeedbackPhase,
  validFeedbackRouteContext,
  type DevSquadAdoFeedbackRouteInput,
  type DevSquadAdoRoutePhase,
} from "./DevSquadAdoFeedbackRouting.js";
import type {
  DevSquadAdoCommentFeedbackDependencies,
  DevSquadAdoCommentFeedbackRecoveryDependencies,
  DevSquadAdoCommentFeedbackRecoveryRequest,
  DevSquadAdoCommentFeedbackResult,
  DevSquadAdoCommentFeedbackRouteAuthorizationRequest,
  DevSquadAdoFeedbackControlEvidenceRequest,
  DevSquadAdoFeedbackReworkSourceRequest,
  RunDevSquadAdoCommentFeedbackRequest,
} from "./DevSquadAdoCommentFeedbackTypes.js";
import type {
  DevSquadAdoPhaseDependencies,
  DevSquadAdoPhaseInput,
} from "./DevSquadAdoPhaseTypes.js";

export type * from "./DevSquadAdoCommentFeedbackTypes.js";

const routeEffects: Readonly<
  Record<DevSquadAdoRoutePhase, DevSquadAdoPhaseInput["phase"]["kind"]>
> = {
  design: "prepare",
  spec: "prepare",
  plan: "prepare",
  implement: "implement",
  review: "prepare",
  finalize: "prepare",
};

function failure(error: unknown): DevSquadAdoCommentFeedbackResult["reason"] {
  if (error instanceof CommentFeedbackFault) return error.reason;
  if (error instanceof PhaseFault) {
    if (
      error.reason === "deadline" ||
      error.reason === "cancelled" ||
      error.reason === "call-limit" ||
      error.reason === "input-limit" ||
      error.reason === "invalid-input"
    )
      return error.reason;
    return "dependency-failed";
  }
  return "invalid-input";
}

function timeout(value: unknown, fallback: number) {
  const result = value ?? fallback;
  if (
    typeof result !== "number" ||
    !Number.isSafeInteger(result) ||
    result < 1 ||
    result > 300000
  )
    throw new CommentFeedbackFault("invalid-input");
  return result;
}

function expiry(value: unknown, now: number) {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  if (
    !Number.isFinite(parsed) ||
    new Date(parsed).toISOString() !== value ||
    parsed <= now ||
    parsed - now > 5000
  )
    throw new CommentFeedbackFault("route-denied");
  return parsed;
}

function linkSignals(...signals: Array<AbortSignal | undefined>) {
  const controller = new AbortController();
  const active = signals.filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const abort = () => controller.abort();
  for (const signal of active) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: controller.signal,
    close: () => {
      for (const signal of active) signal.removeEventListener("abort", abort);
    },
  };
}

function pullRequestNumber(value: string): number | null {
  const match = /(?:^|[\s:_-])pr[-\s:_#]*(\d+)(?:$|[\s:_-])/i.exec(value);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function defaultRouteContext(
  input: ReturnType<typeof commentFeedbackInput>,
): DevSquadAdoFeedbackRouteInput["context"] {
  const firstEvidence = input.normalization.evidence[0];
  const provider =
    firstEvidence && /ado|azure/i.test(firstEvidence.provider)
      ? "azure-devops"
      : "github";
  const sourceId = `feedback:${input.source.input.occurrence}`;
  const branch =
    input.source.input.phase.kind === "implement"
      ? input.source.input.phase.execution.branch.sourceBranch
      : null;
  const targetBranch =
    input.source.input.phase.kind === "implement"
      ? input.source.input.phase.execution.branch.targetBranch
      : "main";
  const repository =
    input.source.input.phase.kind === "implement"
      ? input.source.input.phase.execution.repo.hostRepoPath
      : "host-repository";
  const prNumber =
    firstEvidence === undefined
      ? null
      : pullRequestNumber(firstEvidence.containerId);
  if (prNumber !== null)
    return {
      kind: "pull-request",
      provider,
      repository,
      pullRequestNumber: prNumber,
      sourceBranch: branch ?? "host-branch",
      targetBranch,
      sessionId: null,
      sourceId,
      workItemId: input.workItemId,
    };
  return {
    kind: "work-item",
    provider,
    organization: "host",
    project: "sandcastle",
    workItemId: input.workItemId,
    sourceId,
    branch,
    sessionId: null,
    pullRequestNumber: null,
  };
}

function isRouteStatus(value: string): boolean {
  return [
    "ready",
    "failed",
    "paused",
    "blocked",
    "unknown",
    "pending-approval",
  ].includes(value);
}

async function verifyReworkContext(
  input: ReturnType<typeof commentFeedbackInput>,
  selected: Extract<typeof input.selection.phase, { kind: "continue-rework" }>,
  phase: DevSquadAdoPhaseDependencies,
  verify: DevSquadAdoCommentFeedbackDependencies["verifyReworkSource"],
  life: PhaseLifecycle,
) {
  if (!verify) throw new CommentFeedbackFault("rework-context-unverified");
  const { workItemId } = input;
  const { expected } = input.selection;
  const response = phaseFields(
    await life.call(() => phase.ledger.readRecord(workItemId)),
    ["ok", "value"],
  );
  const record =
    response.ok === true
      ? inspectDesignGateRecord(response.value, workItemId)
      : null;
  const references = record && retainedReworkReferences(record);
  const { execution, approval } = selected.phase;
  if (
    !record ||
    !references ||
    record.revision !== expected.revision ||
    record.phase !== expected.phase ||
    record.status !== expected.status ||
    references.branch !== execution.branch.sourceBranch ||
    (record.worktreePath !== null &&
      record.worktreePath !== execution.repo.worktreePath)
  )
    throw new CommentFeedbackFault("rework-context-unverified");

  const request: DevSquadAdoFeedbackReworkSourceRequest = {
    workItemId,
    expected,
    references,
    target: approval.target,
    targetBranch: execution.branch.targetBranch,
    evidence: input.normalization.evidence,
    evidenceDigest: input.evidenceDigest,
    challenge: randomBytes(32).toString("base64url"),
  };
  const proof = phaseCopy(
    await life.call((signal) => verify(phaseCopy(request), signal)),
  );
  if (
    proof?.kind !== "verified" ||
    !exactKeys(proof, ["kind", "request", "context", "immutableEvidenceId"]) ||
    !commentFeedbackEqual(proof.request, request) ||
    !phaseText(proof.immutableEvidenceId)
  )
    throw new CommentFeedbackFault("rework-context-unverified");

  const { context, immutableEvidenceId } = proof;
  if (
    !context ||
    !["github", "azure-devops"].includes(context.provider) ||
    !validFeedbackRouteContext(context) ||
    context.workItemId !== workItemId ||
    context.sessionId !== references.sessionId ||
    context.pullRequestNumber === null ||
    (context.kind === "pull-request"
      ? context.sourceBranch !== references.branch ||
        context.targetBranch !== execution.branch.targetBranch ||
        !exactKeys(context, [
          "kind",
          "provider",
          "repository",
          "pullRequestNumber",
          "sourceBranch",
          "targetBranch",
          "sessionId",
          "sourceId",
          "workItemId",
        ])
      : context.branch !== references.branch ||
        !exactKeys(context, [
          "kind",
          "provider",
          "organization",
          "project",
          "workItemId",
          "sourceId",
          "branch",
          "sessionId",
          "pullRequestNumber",
        ]))
  )
    throw new CommentFeedbackFault("rework-context-unverified");

  return {
    source: { context, immutableEvidenceId },
    binding: {
      ...references,
      sourceEvidenceDigest: gateHash([
        "df17.rework-source.v1",
        immutableEvidenceId,
        Object.entries(context).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      ]),
    },
  };
}

/**
 * Normalize host-observed evidence, require an exact host route grant, then
 * delegate one selected occurrence to slice 16. Comment content is never a grant.
 */
export async function runDevSquadAdoCommentFeedback(
  request: RunDevSquadAdoCommentFeedbackRequest,
  dependencies: DevSquadAdoCommentFeedbackDependencies,
): Promise<DevSquadAdoCommentFeedbackResult> {
  let binding: DevSquadAdoCommentFeedbackResult["binding"] = null;
  let life: PhaseLifecycle | undefined;
  try {
    const input = commentFeedbackInput(request);
    const overallTimeout = timeout(input.timeoutMs, 30000);
    if (input.signal !== undefined && !(input.signal instanceof AbortSignal))
      throw new CommentFeedbackFault("invalid-input");
    const normalize = dependencies.normalizeFeedback;
    const authorize = dependencies.authorizeRoute;
    const selectRoute = dependencies.selectRoute;
    const verifyReworkSource = dependencies.verifyReworkSource;
    const controls = dependencies.controls && { ...dependencies.controls };
    const phase = capturePhaseDependencies(dependencies.phase);
    const utcNow = dependencies.utcNow ?? phase.utcNow ?? Date.now;
    const monotonicNow =
      dependencies.monotonicNow ??
      phase.monotonicNow ??
      (() => performance.now());
    life = new PhaseLifecycle(
      overallTimeout,
      input.signal as AbortSignal | undefined,
      utcNow,
      monotonicNow,
    );
    const lifecycle = life;
    if (
      typeof normalize !== "function" ||
      typeof authorize !== "function" ||
      !phase
    )
      throw new CommentFeedbackFault("invalid-input");

    const source = await lifecycle.call(() =>
      recoverDevSquadAdoPhase(input.source.input, {
        ledger: phase.ledger,
        verifyTerminalReceipt: phase.verifyTerminalReceipt,
        timeoutMs: Math.max(1, Math.floor(lifecycle.check())),
        signal: lifecycle.controller.signal,
        utcNow,
        monotonicNow,
      }),
    );
    verifyCommentFeedbackSource(
      input.source,
      source,
      input.selection.expected.revision,
    );

    const normalizationRequest = phaseCopy(input.normalization);
    let normalized: Awaited<ReturnType<typeof normalize>>;
    try {
      normalized = phaseCopy(
        await lifecycle.call((signal) =>
          normalize(phaseCopy(normalizationRequest), signal),
        ),
      );
    } catch (error) {
      if (
        error instanceof PhaseFault &&
        error.reason !== "deadline" &&
        error.reason !== "cancelled"
      )
        throw new CommentFeedbackFault("normalization-rejected");
      throw error;
    }
    if (
      !normalized ||
      typeof normalized !== "object" ||
      normalized.kind !== "normalized" ||
      !exactKeys(normalized, [
        "kind",
        "request",
        "content",
        "normalizerId",
        "immutableEvidenceId",
      ]) ||
      !commentFeedbackEqual(normalized.request, normalizationRequest) ||
      !phaseText(normalized.normalizerId) ||
      !phaseText(normalized.immutableEvidenceId)
    )
      throw new CommentFeedbackFault("normalization-rejected");
    const prepared = buildCommentFeedbackPhase(
      input.workItemId,
      input.source,
      input.selection,
      input.evidenceDigest,
      normalized.content,
      normalized.normalizerId,
      normalized.immutableEvidenceId,
    );
    binding = prepared.binding;

    const comments = input.normalization.evidence;
    const controlComment = comments.find(
      (entry) => exactFeedbackControl(entry.body) !== undefined,
    );
    if (controlComment && comments.length !== 1)
      return {
        state: "blocked",
        reason: "clarification-required",
        binding,
        phase: null,
      };
    const rawControl =
      controlComment && exactFeedbackControl(controlComment.body);
    const pendingDesign =
      input.selection.expected.status === "pending-approval";
    const phaseRoutingSupported =
      isFeedbackRoutePhase(input.selection.expected.phase) &&
      isRouteStatus(input.selection.expected.status);
    const reworkSelection =
      !rawControl && input.selection.phase.kind === "continue-rework"
        ? input.selection.phase
        : undefined;
    const hasPhaseCommand =
      parseFeedbackPhaseCommand(normalized.content) !== null ||
      comments.some((entry) => parseFeedbackPhaseCommand(entry.body) !== null);
    if (!phaseRoutingSupported && (reworkSelection || hasPhaseCommand))
      return {
        state: "blocked",
        reason: "clarification-required",
        binding,
        phase: null,
      };

    const rework = reworkSelection
      ? await verifyReworkContext(
          input,
          reworkSelection,
          phase,
          verifyReworkSource,
          lifecycle,
        )
      : undefined;
    let selectedPhase = prepared.selectedPhase;
    if (rawControl || phaseRoutingSupported) {
      const routeInput: DevSquadAdoFeedbackRouteInput = {
        text: controlComment?.body ?? normalized.content,
        context: rework?.source.context ?? defaultRouteContext(input),
        ledger: {
          phase: input.selection.expected.phase,
          status: input.selection.expected.status,
        },
        replay: "fresh",
        sourceReceiptState: input.source.receipt.state,
        routeAuthorization: "granted",
      };
      const routeSelector =
        selectRoute ??
        (async (
          request: DevSquadAdoFeedbackRouteInput,
        ): Promise<ReturnType<typeof routeDevSquadAdoFeedbackPhase>> =>
          routeDevSquadAdoFeedbackPhase(request));
      const routeDecision = phaseCopy(
        await lifecycle.call((signal) =>
          routeSelector(phaseCopy(routeInput), signal),
        ),
      );
      if (routeDecision.state === "clarify")
        return {
          state: "blocked",
          reason: "clarification-required",
          binding,
          phase: null,
        };
      if (routeDecision.state === "blocked")
        return {
          state: "blocked",
          reason: "route-denied",
          binding,
          phase: null,
        };
      if (routeDecision.state === "routed" && routeDecision.reason !== "routed")
        throw new CommentFeedbackFault("route-denied");
      if (
        rework &&
        (routeDecision.state !== "routed" ||
          routeDecision.route?.phase !== "implement" ||
          routeDecision.route.authority !== "phase-only" ||
          !commentFeedbackEqual(
            routeDecision.route.context,
            rework.source.context,
          ))
      )
        throw new CommentFeedbackFault("rework-context-unverified");
      if (routeDecision.control !== undefined) {
        if (
          routeDecision.state !== "routed" ||
          routeDecision.route !== null ||
          !controlComment ||
          routeDecision.control !== rawControl ||
          !feedbackControlStatusAllowed(
            routeDecision.control,
            input.selection.expected.status,
          ) ||
          !controls
        )
          throw new CommentFeedbackFault("route-denied");
        const evidenceRequest: DevSquadAdoFeedbackControlEvidenceRequest = {
          workItemId: input.workItemId,
          action: routeDecision.control,
          comment: controlComment,
          source: input.source,
        };
        const verified = phaseCopy(
          await lifecycle.call((signal) =>
            controls.resolveDecision(phaseCopy(evidenceRequest), signal),
          ),
        );
        if (
          verified?.kind !== "verified" ||
          !commentFeedbackEqual(verified.request, evidenceRequest)
        )
          throw new CommentFeedbackFault("route-denied");
        const { provider, containerId, eventId } = controlComment;
        const control = await runDevSquadAdoHumanControl(
          {
            workItemId: input.workItemId,
            action: {
              kind: evidenceRequest.action,
              occurrence: gateHash([
                "devsquad.feedback-control.v1",
                input.workItemId,
                provider,
                containerId,
                eventId,
              ]),
              expected: input.selection.expected,
              resulting: {
                phase: input.selection.expected.phase,
                status:
                  evidenceRequest.action === "pause" ? "paused" : "cancelled",
              },
              authority: input.selection.authority,
              decision: verified.decision,
            },
            timeoutMs: Math.max(1, Math.floor(lifecycle.check())),
            signal: lifecycle.controller.signal,
          },
          { ...controls, ledger: phase.ledger, utcNow, monotonicNow },
        );
        return {
          state: control.state === "blocked" ? "blocked" : "control",
          reason:
            control.state === "blocked" ? "route-denied" : "control-delegated",
          binding,
          phase: null,
          control,
        };
      }
      if (routeDecision.state === "routed") {
        const route = routeDecision.route;
        if (
          !route ||
          !isFeedbackRoutePhase(route.phase) ||
          route.authority !== "phase-only" ||
          (route.mode !== "slash" && route.mode !== "freeform") ||
          !route.context ||
          !validFeedbackRouteContext(route.context)
        )
          throw new CommentFeedbackFault("route-denied");
        const exactReentry = input.selection.phase.kind === "phase-reentry";
        if (
          selectedPhase.phase.kind !== routeEffects[route.phase] ||
          (exactReentry && selectedPhase.success.phase !== route.phase)
        )
          return {
            state: "blocked",
            reason: "clarification-required",
            binding,
            phase: null,
          };
        if (!exactReentry)
          selectedPhase = phaseInput({
            ...selectedPhase,
            success: { ...selectedPhase.success, phase: route.phase },
          }).input;
      } else if (
        routeDecision.state !== "ignored" ||
        routeDecision.reason !== "not-a-command" ||
        routeDecision.route !== null
      ) {
        throw new CommentFeedbackFault("route-denied");
      } else if (hasPhaseCommand) {
        return {
          state: "blocked",
          reason: "clarification-required",
          binding,
          phase: null,
        };
      }
    }
    if (rawControl || pendingDesign || exactFeedbackControl(normalized.content))
      throw new CommentFeedbackFault("route-denied");
    if (rework)
      selectedPhase = phaseInput({
        ...selectedPhase,
        feedback: { ...prepared.feedback, rework: rework.binding },
      }).input;

    const routeRequest: DevSquadAdoCommentFeedbackRouteAuthorizationRequest = {
      workItemId: input.workItemId,
      source: input.source,
      evidenceDigest: input.evidenceDigest,
      normalizerId: normalized.normalizerId,
      normalizedEvidenceId: normalized.immutableEvidenceId,
      normalizedDigest: prepared.normalizedDigest,
      normalizedContent: normalized.content,
      selectedPhase,
      ...(rework ? { reworkSource: rework.source } : {}),
      challenge: randomBytes(32).toString("base64url"),
      ownerId: input.selection.authority.ownerId,
      fencingValue: input.selection.authority.fencingValue,
    };
    let granted: Awaited<ReturnType<typeof authorize>>;
    try {
      granted = phaseCopy(
        await lifecycle.call((signal) =>
          authorize(phaseCopy(routeRequest), signal),
        ),
      );
    } catch (error) {
      if (
        error instanceof PhaseFault &&
        error.reason !== "deadline" &&
        error.reason !== "cancelled"
      )
        throw new CommentFeedbackFault("route-denied");
      throw error;
    }
    const receivedRemaining = lifecycle.check();
    const receivedUtc = lifecycle.now();
    if (
      !granted ||
      typeof granted !== "object" ||
      granted.kind !== "granted" ||
      !exactKeys(granted, ["kind", "request", "expiresAt"]) ||
      !commentFeedbackEqual(granted.request, routeRequest)
    )
      throw new CommentFeedbackFault("route-denied");
    const expiresAt = expiry(granted.expiresAt, receivedUtc);
    const checkRoute = () => {
      const elapsed = receivedRemaining - lifecycle.check();
      if (lifecycle.now() >= expiresAt || receivedUtc + elapsed >= expiresAt)
        throw new CommentFeedbackFault("route-denied");
    };
    checkRoute();

    const authorizePhase = phase.authorizePhase;
    const phaseWithRouteGrant: DevSquadAdoPhaseDependencies = {
      ...phase,
      authorizePhase: async (phaseRequest, signal) => {
        if (phaseRequest.action !== "reserve")
          return authorizePhase(phaseRequest, signal);
        if (phaseRequest.action === "reserve")
          try {
            checkRoute();
          } catch {
            return { kind: "denied" };
          }
        let result: Awaited<ReturnType<typeof authorizePhase>>;
        try {
          result = phaseCopy(await authorizePhase(phaseRequest, signal));
          checkRoute();
        } catch {
          return { kind: "denied" };
        }
        if (result.kind !== "granted") return result;
        const phaseExpiry = Date.parse(result.expiresAt);
        if (
          !Number.isFinite(phaseExpiry) ||
          new Date(phaseExpiry).toISOString() !== result.expiresAt
        )
          return result;
        return {
          ...result,
          expiresAt: new Date(Math.min(phaseExpiry, expiresAt)).toISOString(),
        };
      },
      utcNow,
      monotonicNow,
    };

    const selectedTimeout = timeout(input.selection.timeoutMs, overallTimeout);
    const phaseSignal = linkSignals(
      input.signal as AbortSignal | undefined,
      lifecycle.controller.signal,
    );
    let phaseResult;
    try {
      phaseResult = (
        await runDevSquadAdoPhaseStep(
          {
            ...selectedPhase,
            authority: input.selection.authority,
            timeoutMs: Math.max(
              1,
              Math.floor(Math.min(selectedTimeout, lifecycle.check())),
            ),
            signal: phaseSignal.signal,
          },
          { phase: phaseWithRouteGrant },
        )
      ).phase;
    } finally {
      phaseSignal.close();
    }
    return {
      state: "delegated",
      reason: "delegated",
      binding,
      phase: phaseResult,
    };
  } catch (error) {
    return {
      state: "blocked",
      reason: failure(error),
      binding,
      phase: null,
    };
  } finally {
    life?.close();
  }

  function capturePhaseDependencies(
    value: DevSquadAdoPhaseDependencies,
  ): DevSquadAdoPhaseDependencies {
    if (!value?.ledger) throw new CommentFeedbackFault("invalid-input");
    const ledger = value.ledger;
    return {
      ledger: {
        readRecord: ledger.readRecord.bind(ledger),
        checkpoint: ledger.checkpoint.bind(ledger),
      },
      authorizePhase: value.authorizePhase,
      verifyDesignAuthorization: value.verifyDesignAuthorization,
      verifyCurrentTarget: value.verifyCurrentTarget,
      verifyTerminalReceipt: value.verifyTerminalReceipt,
      prepare: value.prepare,
      execution:
        value.execution === undefined
          ? undefined
          : {
              execute: value.execution.execute,
              resume: value.execution.resume,
              runValidationCommand: value.execution.runValidationCommand,
            },
      ...(value.sandcastle === undefined
        ? {}
        : {
            sandcastle: snapshotDevSquadSandcastleRunConfig(value.sandcastle),
          }),
      utcNow: value.utcNow,
      monotonicNow: value.monotonicNow,
    };
  }
}

/** Read-only source/selection correlation. It never normalizes or routes again. */
export async function recoverDevSquadAdoCommentFeedback(
  request: DevSquadAdoCommentFeedbackRecoveryRequest,
  dependencies: DevSquadAdoCommentFeedbackRecoveryDependencies,
): Promise<DevSquadAdoCommentFeedbackResult> {
  let binding: DevSquadAdoCommentFeedbackResult["binding"] = null;
  let life: PhaseLifecycle | undefined;
  try {
    const input = commentFeedbackRecoveryInput(request);
    binding = input.binding;
    const timeoutMs = timeout(input.timeoutMs, 10000);
    if (input.signal !== undefined && !(input.signal instanceof AbortSignal))
      throw new CommentFeedbackFault("invalid-input");
    const phase = captureRecoveryDependencies(dependencies.phase);
    const verifySource =
      dependencies.verifySourceReceipt ?? phase.verifyTerminalReceipt;
    const utcNow = dependencies.utcNow ?? phase.utcNow ?? Date.now;
    const monotonicNow =
      dependencies.monotonicNow ??
      phase.monotonicNow ??
      (() => performance.now());
    life = new PhaseLifecycle(
      timeoutMs,
      input.signal as AbortSignal | undefined,
      utcNow,
      monotonicNow,
    );
    const lifecycle = life;
    const sourceResult = await lifecycle.call(() =>
      recoverDevSquadAdoPhase(input.source.input, {
        ledger: phase.ledger,
        verifyTerminalReceipt: verifySource,
        timeoutMs: Math.max(1, Math.floor(lifecycle.check())),
        signal: lifecycle.controller.signal,
        utcNow,
        monotonicNow,
      }),
    );
    verifyCommentFeedbackSource(
      input.source,
      sourceResult,
      input.selectedPhase.expected.revision,
    );
    const selectedResult = await lifecycle.call(() =>
      recoverDevSquadAdoPhase(input.selectedPhase, {
        ledger: phase.ledger,
        verifyTerminalReceipt: phase.verifyTerminalReceipt,
        timeoutMs: Math.max(1, Math.floor(lifecycle.check())),
        signal: lifecycle.controller.signal,
        utcNow,
        monotonicNow,
      }),
    );
    if (selectedResult.reason === "deadline")
      throw new CommentFeedbackFault("deadline");
    return {
      state: "delegated",
      reason: "delegated",
      binding,
      phase: selectedResult,
    };
  } catch (error) {
    return {
      state: "blocked",
      reason: failure(error),
      binding,
      phase: null,
    };
  } finally {
    life?.close();
  }

  function captureRecoveryDependencies(
    value: DevSquadAdoCommentFeedbackRecoveryDependencies["phase"],
  ): DevSquadAdoCommentFeedbackRecoveryDependencies["phase"] {
    if (!value?.ledger) throw new CommentFeedbackFault("invalid-input");
    return {
      ledger: {
        readRecord: value.ledger.readRecord.bind(value.ledger),
      },
      verifyTerminalReceipt: value.verifyTerminalReceipt,
      utcNow: value.utcNow,
      monotonicNow: value.monotonicNow,
    };
  }
}

function exactKeys(value: object, expected: readonly string[]) {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => actual.includes(key))
  );
}
