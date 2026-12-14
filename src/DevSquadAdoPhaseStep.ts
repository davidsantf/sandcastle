import {
  recoverDevSquadAdoPhase,
  runDevSquadAdoPhase,
} from "./DevSquadAdoPhaseRunner.js";
import type {
  DevSquadAdoPhaseDependencies,
  DevSquadAdoPhaseRecoveryDependencies,
  DevSquadAdoPhaseResult,
  RunDevSquadAdoPhaseRequest,
} from "./DevSquadAdoPhaseTypes.js";

type RecoverPhase = typeof recoverDevSquadAdoPhase;
type RunPhase = typeof runDevSquadAdoPhase;

export interface DevSquadAdoPhaseStepDependencies {
  readonly phase: DevSquadAdoPhaseDependencies;
  readonly recovery?: Omit<DevSquadAdoPhaseRecoveryDependencies, "ledger">;
  readonly recoverPhase?: RecoverPhase;
  readonly runPhase?: RunPhase;
}

export interface DevSquadAdoPhaseStepResult {
  readonly state: "advanced" | "unchanged";
  readonly phase: DevSquadAdoPhaseResult;
}

/** Drive at most one safe selected occurrence by checking retained state first. */
export async function runDevSquadAdoPhaseStep(
  request: RunDevSquadAdoPhaseRequest,
  dependencies: DevSquadAdoPhaseStepDependencies,
): Promise<DevSquadAdoPhaseStepResult> {
  const { authority: _authority, timeoutMs, signal, ...phaseInput } = request;
  const recover = dependencies.recoverPhase ?? recoverDevSquadAdoPhase;
  const run = dependencies.runPhase ?? runDevSquadAdoPhase;
  void _authority;
  const recovered = await recover(phaseInput, {
    ledger: dependencies.phase.ledger,
    verifyTerminalReceipt: dependencies.phase.verifyTerminalReceipt,
    timeoutMs,
    signal,
    utcNow: dependencies.recovery?.utcNow ?? dependencies.phase.utcNow,
    monotonicNow:
      dependencies.recovery?.monotonicNow ?? dependencies.phase.monotonicNow,
  });
  if (recovered.state !== "unreserved")
    return { state: "unchanged", phase: recovered };
  return {
    state: "advanced",
    phase: await run(request, dependencies.phase),
  };
}
