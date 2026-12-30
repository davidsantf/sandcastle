import { randomUUID } from "node:crypto";
import os from "node:os";
import {
  freezeOrchestrationValue,
  snapshotOrchestrationFocus,
  type OrchestrationFocus,
} from "./OrchestrationFocus.js";
import {
  createOrchestrationOperations,
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
  type OrchestrationOperations,
  type OrchestrationOperationEvidence,
  type ServiceWorkspaceStore,
} from "./OrchestrationOperations.js";

export interface LocalOrchestrationPollBackoff {
  /** Ceiling for the idle delay; at least `pollIntervalMs`. */
  maxIntervalMs: number;
  /** Growth factor applied after each unchanged pass, in (1, 10]. */
  multiplier: number;
}

export interface LocalOrchestrationConfiguration {
  id: string;
  revision: number;
  focus: OrchestrationFocus;
  pollIntervalMs: number;
  /** Opt-in idle backoff; absent keeps the fixed `pollIntervalMs` cadence. */
  pollBackoff?: LocalOrchestrationPollBackoff;
}

/**
 * Bounded idle delay: unchanged passes grow the wait geometrically from
 * `pollIntervalMs` up to the ceiling; any change resets `idlePasses` to 0.
 */
export function localOrchestrationPollDelayMs(
  configuration: Pick<
    LocalOrchestrationConfiguration,
    "pollIntervalMs" | "pollBackoff"
  >,
  idlePasses: number,
): number {
  const { pollIntervalMs, pollBackoff } = configuration;
  if (!pollBackoff || idlePasses <= 0) return pollIntervalMs;
  return Math.min(
    pollBackoff.maxIntervalMs,
    Math.round(
      pollIntervalMs * pollBackoff.multiplier ** Math.min(idlePasses, 64),
    ),
  );
}

export interface LocalOrchestrationTickContext<
  C extends LocalOrchestrationConfiguration = LocalOrchestrationConfiguration,
> {
  configuration: C;
  store: ServiceWorkspaceStore;
  signal: AbortSignal;
  /** Already-admitted native phases may drain on pause; stop/deadline still abort. */
  settlementSignal?: AbortSignal;
  ownerId: string;
  passId: string;
  operations: OrchestrationOperations;
}

export interface LocalOrchestrationServiceStatus {
  state: "idle" | "running" | "paused" | "stopping" | "stopped" | "blocked";
  ownerId: string;
  passes: number;
  diagnostic: string;
  focus: OrchestrationFocus;
  operations: { reserved: number; completed: number };
  evidence: OrchestrationOperationEvidence[];
  /** Wait before the next pass; above `pollIntervalMs` only while idle backoff applies. Absent from older services. */
  pollDelayMs?: number;
  lastFailure: LocalOrchestrationFailure | null;
  failureEvidence: "none" | "acknowledged" | "unacknowledged";
}

const failurePhases = [
  "configuration",
  "admission",
  "tick",
  "settlement",
  "control",
  "release",
] as const;
type FailurePhase = (typeof failurePhases)[number];
const failureClassifications = [
  "configuration-invalid",
  "admission-rejected",
  "host-callback-failed",
  "settlement-unacknowledged",
  "control-unacknowledged",
  "ownership-release-unacknowledged",
  "ownership-lost",
  "timeout",
  "access-denied",
  "dependency-unavailable",
  "storage-unavailable",
  "cancelled",
] as const;
type FailureClassification = (typeof failureClassifications)[number];

export interface LocalOrchestrationFailure {
  schemaVersion: 1;
  ownerId: string;
  passId: string | null;
  configurationRevision: number;
  phase: FailurePhase;
  classification: FailureClassification;
  at: string;
}

const failureKey = (workspaceId: string) =>
  `service-failure/${orchestrationServiceDigest(workspaceId)}`;

export function readLocalOrchestrationFailure(
  store: ServiceWorkspaceStore,
  workspaceId: string,
): LocalOrchestrationFailure | null {
  const value = store.read(failureKey(workspaceId)).value;
  if (value === null) return null;
  if (
    !value ||
    typeof value !== "object" ||
    !("schemaVersion" in value) ||
    value.schemaVersion !== 1 ||
    !("ownerId" in value) ||
    typeof value.ownerId !== "string" ||
    !/^[a-f0-9-]{36}$/.test(value.ownerId) ||
    !("passId" in value) ||
    (value.passId !== null &&
      (typeof value.passId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(value.passId))) ||
    !("configurationRevision" in value) ||
    typeof value.configurationRevision !== "number" ||
    !Number.isSafeInteger(value.configurationRevision) ||
    value.configurationRevision < 1 ||
    !("phase" in value) ||
    !failurePhases.some((phase) => phase === value.phase) ||
    !("classification" in value) ||
    !failureClassifications.some(
      (classification) => classification === value.classification,
    ) ||
    !("at" in value) ||
    typeof value.at !== "string" ||
    value.at.length > 40 ||
    !Number.isFinite(Date.parse(value.at)) ||
    Object.keys(value).length !== 7
  )
    throw new Error(
      "invalid-service-failure-evidence: inspect canonical journal",
    );
  return structuredClone(value) as LocalOrchestrationFailure;
}

function classifyFailure(
  phase: FailurePhase,
  error: unknown,
): FailureClassification {
  try {
    if (error && typeof error === "object") {
      const code: unknown = Object.getOwnPropertyDescriptor(
        error,
        "code",
      )?.value;
      const name: unknown = Object.getOwnPropertyDescriptor(
        error,
        "name",
      )?.value;
      const message: unknown = Object.getOwnPropertyDescriptor(
        error,
        "message",
      )?.value;
      if (code === "ETIMEDOUT") return "timeout";
      if (code === "EACCES" || code === "EPERM") return "access-denied";
      if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET")
        return "dependency-unavailable";
      if (
        code === "ENOSPC" ||
        code === "SQLITE_BUSY" ||
        code === "SQLITE_FULL" ||
        code === "ERR_SQLITE_ERROR"
      )
        return "storage-unavailable";
      if (code === "ABORT_ERR" || name === "AbortError") return "cancelled";
      if (
        message === "workspace ownership guard is stale" ||
        message === "service-control-conflict-or-ownership-lost"
      )
        return "ownership-lost";
    }
  } catch {
    // Error objects are untrusted; even descriptor/prototype traps add no evidence.
  }
  return {
    configuration: "configuration-invalid",
    admission: "admission-rejected",
    tick: "host-callback-failed",
    settlement: "settlement-unacknowledged",
    control: "control-unacknowledged",
    release: "ownership-release-unacknowledged",
  }[phase] as FailureClassification;
}

const failureGuidance: Record<FailurePhase, string> = {
  configuration: "validate or migrate trusted host configuration",
  admission: "inspect ownership, exact grants, and operation budgets",
  tick: "inspect host dependency availability and canonical operation evidence",
  settlement: "reconcile unresolved operation evidence before retrying",
  control: "inspect canonical control state and journal availability",
  release: "inspect current ownership and canonical journal before restarting",
};

export interface LocalOrchestrationServiceHandle {
  status(): LocalOrchestrationServiceStatus;
  pause(): void;
  resume(): void;
  updateFocus(focus: OrchestrationFocus): void;
  stop(): Promise<void>;
  done: Promise<void>;
}

export interface LocalOrchestrationServiceOptions<
  C extends LocalOrchestrationConfiguration = LocalOrchestrationConfiguration,
> {
  configuration: C;
  store: ServiceWorkspaceStore;
  tick(context: LocalOrchestrationTickContext<C>): Promise<unknown>;
  signal?: AbortSignal;
  /** Re-parse trusted host configuration before each pass. */
  reloadConfiguration?: () => C;
  /**
   * Awaited after the loop ends and before ownership is released, so
   * ownership-scoped background work can settle while still exclusive.
   * Failures are recorded and do not prevent the release.
   */
  beforeRelease?: () => Promise<void>;
}

interface Ownership {
  ownerId: string;
  pid: number;
  hostname: string;
  state: "active" | "released";
  lockIdentity?: string;
}

function ownership(value: unknown): Ownership | null {
  if (value === null) return null;
  if (
    !value ||
    typeof value !== "object" ||
    !("ownerId" in value) ||
    typeof value.ownerId !== "string" ||
    !("pid" in value) ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    !("hostname" in value) ||
    typeof value.hostname !== "string" ||
    !("state" in value) ||
    (value.state !== "active" && value.state !== "released") ||
    ("lockIdentity" in value &&
      (typeof value.lockIdentity !== "string" ||
        !/^\d+:\d+$/.test(value.lockIdentity)))
  )
    throw new Error("invalid-service-ownership: inspect canonical journal");
  return value as Ownership;
}

function probePid(prior: Ownership): "active" | "dead" {
  try {
    process.kill(prior.pid, 0);
    return "active";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH")
      return "dead";
    throw new Error("service owner liveness could not be confirmed", {
      cause: error,
    });
  }
}

const serviceOwnerKey = (id: string) =>
  `service-owner/${orchestrationServiceDigest(id)}`;

export function readLocalOrchestrationOwnerState(
  store: ServiceWorkspaceStore,
  id: string,
): "released" | "active" | "dead" {
  const prior = ownership(store.read(serviceOwnerKey(id)).value);
  if (!prior || prior.state === "released") return "released";
  if (prior.hostname !== os.hostname())
    throw new Error(
      "service ownership is unconfirmed or belongs to a different host",
    );
  if (prior.lockIdentity === undefined) {
    const state = probePid(prior);
    if (process.platform === "linux" && state === "dead")
      throw new Error(
        "service ownership is unconfirmed: legacy Linux owner has no namespace proof",
      );
    return state;
  }
  try {
    const lock = store.acquireServiceOwnerLock?.(prior.lockIdentity);
    if (!lock) throw new Error("service-owner-lock-unavailable");
    lock.release();
    return "dead";
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "service-already-owned: coordinator lock is held"
    )
      return "active";
    throw error;
  }
}

function snapshot<C extends LocalOrchestrationConfiguration>(
  configuration: C,
): C {
  const copy = structuredClone(configuration);
  if (
    typeof copy.id !== "string" ||
    !copy.id ||
    !Number.isSafeInteger(copy.revision) ||
    copy.revision < 1 ||
    !Number.isSafeInteger(copy.pollIntervalMs) ||
    copy.pollIntervalMs < 10 ||
    (copy.pollBackoff !== undefined &&
      (!Number.isSafeInteger(copy.pollBackoff.maxIntervalMs) ||
        copy.pollBackoff.maxIntervalMs < copy.pollIntervalMs ||
        copy.pollBackoff.maxIntervalMs > 3_600_000 ||
        typeof copy.pollBackoff.multiplier !== "number" ||
        !(copy.pollBackoff.multiplier > 1) ||
        copy.pollBackoff.multiplier > 10))
  )
    throw new Error("invalid-service-configuration");
  copy.focus = snapshotOrchestrationFocus(copy.focus);
  return freezeOrchestrationValue(copy);
}

function isNarrower(
  base: OrchestrationFocus,
  next: OrchestrationFocus,
): boolean {
  const modes = ["observe", "propose", "execute"];
  return (
    modes.indexOf(next.mode) <= modes.indexOf(base.mode) &&
    next.projectIds.every((id) => base.projectIds.includes(id)) &&
    next.permissions.every((grant) =>
      base.permissions.some(
        (allowed) =>
          grant.projectId === allowed.projectId &&
          grant.action === allowed.action,
      ),
    ) &&
    (["team", "iteration", "query"] as const).every(
      (key) => base[key] === undefined || next[key] === base[key],
    ) &&
    next.maxConcurrency <= base.maxConcurrency &&
    (next.maxActiveDeliveries ?? 1) <= (base.maxActiveDeliveries ?? 1) &&
    next.budgets.maxItems <= base.budgets.maxItems &&
    next.budgets.maxAttempts <= base.budgets.maxAttempts &&
    next.budgets.maxRuntimeMs <= base.budgets.maxRuntimeMs
  );
}

export async function startLocalOrchestrationService<
  C extends LocalOrchestrationConfiguration,
>(
  options: LocalOrchestrationServiceOptions<C>,
): Promise<LocalOrchestrationServiceHandle> {
  return start(options, false);
}

export async function runLocalOrchestrationPass<
  C extends LocalOrchestrationConfiguration,
>(
  options: LocalOrchestrationServiceOptions<C>,
): Promise<LocalOrchestrationServiceStatus> {
  const handle = start(options, true);
  await handle.done;
  return handle.status();
}

function start<C extends LocalOrchestrationConfiguration>(
  options: LocalOrchestrationServiceOptions<C>,
  once: boolean,
): LocalOrchestrationServiceHandle {
  const configuration = snapshot(options.configuration);
  const store = options.store;
  const ownerKey = serviceOwnerKey(configuration.id);
  const passKey = `service-in-flight/${orchestrationServiceDigest(configuration.id)}`;
  const prior = store.read(ownerKey);
  const previousOwner = ownership(prior.value);
  const hostname = os.hostname();
  if (previousOwner?.state === "active" && previousOwner.hostname !== hostname)
    throw new Error("service-already-owned: foreign-host owner");
  const expectedLock =
    previousOwner?.state === "active" ? previousOwner.lockIdentity : undefined;
  const lock = store.acquireServiceOwnerLock?.(expectedLock);
  try {
    if (previousOwner?.state === "active") {
      if (expectedLock !== undefined) {
        if (!lock) throw new Error("service-owner-lock-unavailable");
      } else if (lock || probePid(previousOwner) !== "dead") {
        throw new Error(
          "service-already-owned: live or unverified legacy owner",
        );
      }
    }
    // A released kernel lock proves the coordinator is gone, not its workers.
    if (store.read(passKey).value !== null)
      throw new Error(
        "service-already-owned: interrupted pass may still have a writer",
      );
    const owner: Ownership = {
      ownerId: randomUUID(),
      pid: process.pid,
      hostname,
      state: "active",
      ...(lock ? { lockIdentity: lock.identity } : {}),
    };
    const handle = startOwned(
      options,
      once,
      configuration,
      owner,
      prior.version,
      passKey,
    );
    if (!lock) return handle;
    const done = handle.done.finally(() => lock.release());
    return {
      ...handle,
      done,
      async stop() {
        await handle.stop();
        await done;
      },
    };
  } catch (error) {
    lock?.release();
    throw error;
  }
}

function startOwned<C extends LocalOrchestrationConfiguration>(
  options: LocalOrchestrationServiceOptions<C>,
  once: boolean,
  configuration: C,
  owner: Ownership,
  priorVersion: number,
  passKey: string,
): LocalOrchestrationServiceHandle {
  const store = options.store;
  const namespace = orchestrationServiceDigest(configuration.id);
  const ownerKey = serviceOwnerKey(configuration.id);
  const controlKey = `service-control/${namespace}`;
  const event = (kind: string) => ({ kind, at: new Date().toISOString() });
  if (
    !store.compareAndSwap(ownerKey, priorVersion, owner, event("service-owned"))
  )
    throw new Error("service-ownership-conflict");
  const ownerVersion = priorVersion + 1;
  const guarded = store.withGuard({
    key: ownerKey,
    version: ownerVersion,
    valueDigest: orchestrationServiceDigest(owner),
  });
  let paused = false;
  let focus = configuration.focus;
  let controlVersion = 0;
  let state: LocalOrchestrationServiceStatus["state"] = "idle";
  let diagnostic = "service-started";
  let passes = 0;
  let stopping = false;
  let active: AbortController | undefined;
  let settling: AbortController | undefined;
  let activeOperations: OrchestrationOperations | undefined;
  let lastEvidence: OrchestrationOperationEvidence[] = [];
  let lastFailure: LocalOrchestrationFailure | null = null;
  let failureEvidence: LocalOrchestrationServiceStatus["failureEvidence"] =
    "none";
  let currentPassId: string | null = null;
  let passOutstanding = false;
  let wake: (() => void) | undefined;
  let idlePasses = 0;
  let lastPassDigest: string | undefined;
  let pollDelayMs = configuration.pollIntervalMs;
  function resetBackoff() {
    idlePasses = 0;
    lastPassDigest = undefined;
    pollDelayMs = configuration.pollIntervalMs;
  }
  function configurationChanged() {
    if (pollDelayMs <= configuration.pollIntervalMs) return false;
    try {
      const stored = store.read("workspace:configuration").value;
      return (
        stored !== null &&
        orchestrationServiceDigest(stored) !==
          orchestrationServiceDigest(configuration)
      );
    } catch {
      return true;
    }
  }

  function recordFailure(phase: FailurePhase, error: unknown) {
    lastFailure = {
      schemaVersion: 1,
      ownerId: owner.ownerId,
      passId: currentPassId,
      configurationRevision: configuration.revision,
      phase,
      classification: classifyFailure(phase, error),
      at: new Date().toISOString(),
    };
    diagnostic = `service-${phase}-${lastFailure.classification}: ${failureGuidance[phase]}`;
    failureEvidence = "unacknowledged";
    try {
      const key = failureKey(configuration.id);
      const current = guarded.read(key);
      if (
        guarded.compareAndSwap(key, current.version, lastFailure, {
          kind: "service-failed",
          at: lastFailure.at,
        })
      ) {
        failureEvidence = "acknowledged";
        return;
      }
    } catch {
      // The visible diagnostic must not pretend failed persistence was durable.
    }
    diagnostic = `service-failure-evidence-unacknowledged: ${phase}/${lastFailure.classification}; inspect ownership and canonical journal`;
  }

  function writeControl() {
    const record = guarded.read(controlKey);
    const value = {
      paused,
      focus,
      configurationRevision: configuration.revision,
    };
    if (
      !guarded.compareAndSwap(
        controlKey,
        record.version,
        value,
        event("service-control"),
      )
    )
      throw new Error("service-control-conflict-or-ownership-lost");
    controlVersion = record.version + 1;
    active?.abort();
    wake?.();
  }
  try {
    lastFailure = readLocalOrchestrationFailure(guarded, configuration.id);
    if (lastFailure) failureEvidence = "acknowledged";
    const persisted = guarded.read(controlKey).value;
    if (
      persisted &&
      typeof persisted === "object" &&
      "configurationRevision" in persisted &&
      persisted.configurationRevision === configuration.revision
    ) {
      if (
        !("paused" in persisted) ||
        typeof persisted.paused !== "boolean" ||
        !("focus" in persisted)
      )
        throw new Error("invalid-service-control");
      const restored = snapshotOrchestrationFocus(
        persisted.focus as OrchestrationFocus,
      );
      if (!isNarrower(configuration.focus, restored))
        throw new Error("persisted-focus-exceeds-trusted-configuration");
      paused = persisted.paused;
      focus = restored;
      if (paused) {
        state = "paused";
        diagnostic = "service-paused";
      }
    }
    writeControl();
  } catch (error) {
    recordFailure("control", error);
    guarded.compareAndSwap(
      ownerKey,
      ownerVersion,
      { ...owner, state: "released" },
      event("service-start-failed"),
    );
    throw new Error(diagnostic);
  }
  const cancel = () => {
    stopping = true;
    active?.abort();
    settling?.abort();
    wake?.();
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const status = (): LocalOrchestrationServiceStatus => ({
    state,
    ownerId: owner.ownerId,
    passes,
    diagnostic,
    focus: structuredClone(focus),
    operations: readOrchestrationOperationSummary(store, configuration.id),
    evidence: activeOperations?.evidence() ?? structuredClone(lastEvidence),
    pollDelayMs,
    lastFailure: structuredClone(lastFailure),
    failureEvidence,
  });
  const done = loop();
  return {
    status,
    done,
    pause() {
      if (stopping) throw new Error("service-stopping");
      paused = true;
      writeControl();
      state = "paused";
      diagnostic = "paused: admitted effects may still settle";
    },
    resume() {
      if (stopping) throw new Error("service-stopping");
      paused = false;
      resetBackoff();
      writeControl();
      state = active ? "running" : "idle";
      diagnostic = "service-resumed";
    },
    updateFocus(next) {
      if (stopping) throw new Error("service-stopping");
      const candidate = snapshotOrchestrationFocus(next);
      if (!isNarrower(configuration.focus, candidate))
        throw new Error("focus-expansion-requires-trusted-host-configuration");
      focus = candidate;
      resetBackoff();
      writeControl();
      settling?.abort();
    },
    async stop() {
      if (!stopping) {
        state = "stopping";
        cancel();
      }
      await done;
    },
  };

  async function loop(): Promise<void> {
    let phase: FailurePhase = "configuration";
    try {
      while (!stopping) {
        if (!paused) {
          phase = "configuration";
          currentPassId = null;
          if (options.reloadConfiguration) {
            const latest = snapshot(options.reloadConfiguration());
            if (latest.id !== configuration.id)
              throw new Error("workspace-identity-changed");
            if (latest.revision !== configuration.revision) {
              configuration = latest;
              focus = latest.focus;
              resetBackoff();
              writeControl();
            }
          }
          let passStore = guarded.withGuard({
            key: controlKey,
            version: controlVersion,
            valueDigest: orchestrationServiceDigest({
              paused,
              focus,
              configurationRevision: configuration.revision,
            }),
          });
          const configRecord = store.read("workspace:configuration");
          if (configRecord.value !== null) {
            if (
              orchestrationServiceDigest(configRecord.value) !==
              orchestrationServiceDigest(configuration)
            )
              throw new Error(
                "configuration-changed: reload trusted host configuration",
              );
            passStore = passStore.withGuard({
              key: "workspace:configuration",
              version: configRecord.version,
              valueDigest: orchestrationServiceDigest(configRecord.value),
            });
          }
          phase = "admission";
          active = new AbortController();
          settling = new AbortController();
          const timer = setTimeout(() => {
            diagnostic =
              "pass-deadline: waiting for cooperative callback settlement";
            active?.abort();
            settling?.abort();
          }, focus.budgets.maxRuntimeMs);
          const passId = randomUUID();
          currentPassId = passId;
          const operations = createOrchestrationOperations({
            workspaceId: configuration.id,
            store: passStore,
            focus,
            signal: active.signal,
            passId,
          });
          activeOperations = operations;
          state = "running";
          phase = "tick";
          let tickResult: unknown;
          const trackPass = (value: string | null) => {
            if (owner.lockIdentity === undefined) return;
            const { version } = guarded.read(passKey);
            if (
              !guarded.compareAndSwap(
                passKey,
                version,
                value,
                event(
                  value === null
                    ? "service-pass-settled"
                    : "service-pass-started",
                ),
              )
            )
              throw new Error("service-pass-ownership-conflict");
            passOutstanding = value !== null;
          };
          try {
            trackPass(passId);
            tickResult = await options.tick({
              configuration: freezeOrchestrationValue({
                ...structuredClone(configuration),
                focus,
              }),
              store: passStore,
              signal: active.signal,
              settlementSignal: settling.signal,
              ownerId: owner.ownerId,
              passId,
              operations,
            });
          } finally {
            try {
              active.abort();
              settling.abort();
              await operations.settle();
              trackPass(null);
              lastEvidence = operations.evidence();
              activeOperations = undefined;
              clearTimeout(timer);
              active = undefined;
              settling = undefined;
            } catch (error) {
              phase = "settlement";
              throw error;
            }
            try {
              writeControl();
            } catch (error) {
              phase = "control";
              throw error;
            }
          }
          passes++;
          let passDigest: string | undefined;
          try {
            passDigest = orchestrationServiceDigest({
              result: tickResult ?? null,
              evidence: lastEvidence,
            });
          } catch {
            passDigest = undefined;
          }
          idlePasses =
            passDigest !== undefined && passDigest === lastPassDigest
              ? idlePasses + 1
              : 0;
          lastPassDigest = passDigest;
          pollDelayMs = localOrchestrationPollDelayMs(
            configuration,
            idlePasses,
          );
          state = paused ? "paused" : "idle";
          diagnostic = paused ? "service-paused" : "pass-completed";
        }
        if (once) break;
        await new Promise<void>((resolve) => {
          // Long backoff waits re-check trusted configuration every base
          // interval so a configure change is applied without the full wait.
          const deadline = performance.now() + pollDelayMs;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const schedule = () => {
            timer = setTimeout(
              check,
              Math.max(
                0,
                Math.min(
                  deadline - performance.now(),
                  configuration.pollIntervalMs,
                ),
              ),
            );
          };
          function check() {
            if (performance.now() >= deadline || configurationChanged())
              finish();
            else schedule();
          }
          function finish() {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          }
          wake = finish;
          if (stopping) finish();
          else schedule();
        });
      }
      state = "stopped";
    } catch (error) {
      state = "blocked";
      recordFailure(phase, error);
    } finally {
      stopping = true;
      options.signal?.removeEventListener("abort", cancel);
      try {
        await options.beforeRelease?.();
      } catch (error) {
        diagnostic = `service-before-release-failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      try {
        if (
          !passOutstanding &&
          !guarded.compareAndSwap(
            ownerKey,
            ownerVersion,
            { ...owner, state: "released" },
            event("service-released"),
          )
        ) {
          state = "blocked";
          recordFailure(
            "release",
            new Error("workspace ownership guard is stale"),
          );
        }
      } catch (error) {
        state = "blocked";
        recordFailure("release", error);
      }
    }
  }
}
