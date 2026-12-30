import { afterEach, describe, expect, it } from "vitest";
import {
  localOrchestrationPollDelayMs,
  runLocalOrchestrationPass,
  startLocalOrchestrationService,
  type LocalOrchestrationServiceHandle,
  type LocalOrchestrationTickContext,
} from "./LocalOrchestrationService.js";
import {
  localServiceConfiguration,
  closeMemoryServiceStores,
  memoryServiceStore,
  waitForServiceCondition,
} from "./LocalOrchestrationServiceTestSupport.js";
import {
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
  reconcileOrchestrationOperation,
  type OrchestrationOperations,
} from "./OrchestrationOperations.js";

type R1bResult = Awaited<ReturnType<OrchestrationOperations["perform"]>>;
interface R1bObservation {
  entries: number;
  completions: number;
  forbiddenCalls: number;
  ownerHeldWhilePending: boolean;
  settlementAbortedBeforeRelease: boolean | undefined;
  settlementAbortedAtCompletion: boolean | undefined;
  outcome: R1bResult | undefined;
  operations: { reserved: number; completed: number };
  tombstoneState: unknown;
  eventKinds: string[];
}

// Independent fixture expectations, not projections of the service status.
function assertR1bObservation(
  observed: R1bObservation,
  boundary: "pause" | "drain",
) {
  const paused = boundary === "pause";
  expect(observed).toEqual({
    entries: 1,
    completions: 1,
    forbiddenCalls: 0,
    ownerHeldWhilePending: true,
    settlementAbortedBeforeRelease: !paused,
    settlementAbortedAtCompletion: !paused,
    outcome: paused
      ? {
          state: "blocked",
          diagnostic: "host-action-unacknowledged: reconcile; do not retry",
        }
      : { state: "ready", value: "drained-fixture" },
    operations: paused
      ? { reserved: 1, completed: 0 }
      : { reserved: 0, completed: 1 },
    tombstoneState: paused ? "reserved" : "completed",
    eventKinds: [
      "service-operation-admitted",
      "service-operation-reserved",
      ...(paused
        ? []
        : ["service-operation-completed", "service-operation-settled"]),
    ],
  });
}

const handles: LocalOrchestrationServiceHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  closeMemoryServiceStores();
});

describe("user-local service lifecycle", () => {
  it("starts with inactive project grants but never dispatches their effects", async () => {
    const configuration = localServiceConfiguration();
    configuration.focus.permissions.push({
      projectId: "inactive",
      action: "discover",
    });
    let effects = 0;
    const result = await runLocalOrchestrationPass({
      configuration,
      store: memoryServiceStore(),
      tick: async ({ operations }) => {
        expect(
          await operations.perform(
            {
              id: "inactive-project",
              intent: {},
              projectId: "inactive",
              action: "discover",
            },
            async () => effects++,
          ),
        ).toMatchObject({
          state: "blocked",
          diagnostic: "outside-focus: host handoff required",
        });
      },
    });
    expect(result.state).toBe("stopped");
    expect(result.passes).toBe(1);
    expect(result.operations).toEqual({ reserved: 0, completed: 0 });
    expect(effects).toBe(0);
  });

  it("actually polls, shares ownership with manual passes, and stops gracefully", async () => {
    const configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    let passes = 0;
    const handle = await startLocalOrchestrationService({
      configuration,
      store,
      tick: async () => {
        passes++;
      },
    });
    handles.push(handle);
    await waitForServiceCondition(() => passes >= 2);
    await expect(
      runLocalOrchestrationPass({
        configuration,
        store,
        tick: async () => undefined,
      }),
    ).rejects.toThrow("service-already-owned");
    await handle.stop();
    const count = passes;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(passes).toBe(count);
    expect(handle.status().state).toBe("stopped");
    await handle.stop();
    expect(handle.status().state).toBe("stopped");
    const result = await runLocalOrchestrationPass({
      configuration,
      store,
      tick: async () => {
        passes++;
      },
    });
    expect(result.passes).toBe(1);
    expect(passes).toBe(count + 1);
  });

  it("backs off only while passes are unchanged, bounded, and resets on change or resume", async () => {
    const configuration = {
      ...localServiceConfiguration(),
      pollBackoff: { maxIntervalMs: 80, multiplier: 2 },
    };
    let passes = 0;
    let result = "waiting";
    const seen: { delay: number; at: number }[] = [];
    let handle: LocalOrchestrationServiceHandle | undefined;
    handle = await startLocalOrchestrationService({
      configuration,
      store: memoryServiceStore(),
      tick: async () => {
        // Status at tick start reports the delay just waited before this pass.
        if (handle)
          seen.push({
            delay: handle.status().pollDelayMs!,
            at: performance.now(),
          });
        passes++;
        return { result };
      },
    });
    handles.push(handle);
    const sample = async (count: number) => {
      seen.length = 0;
      await waitForServiceCondition(() => seen.length >= count);
      return seen.slice(0, count);
    };
    // Unchanged pass outcomes: 20 -> 40 -> 80, then the ceiling holds.
    await waitForServiceCondition(() => passes >= 1);
    const idle = await sample(6);
    const delays = idle.map((entry) => entry.delay);
    expect(delays.slice(-3)).toEqual([80, 80, 80]);
    expect(delays.every((delay) => delay <= 80)).toBe(true);
    for (let i = 1; i < idle.length; i++)
      expect(idle[i]!.at - idle[i - 1]!.at).toBeGreaterThanOrEqual(
        idle[i]!.delay - 5,
      );
    // A changed outcome resets to the base interval, then grows again.
    result = "feedback-observed";
    const changed = await sample(3);
    expect(changed.map((entry) => entry.delay)).toEqual(
      expect.arrayContaining([20, 40]),
    );
    handle.pause();
    handle.resume();
    expect(handle.status().pollDelayMs).toBe(20);
  });

  it("keeps the fixed interval without opt-in and rejects unbounded backoff", async () => {
    expect(localOrchestrationPollDelayMs({ pollIntervalMs: 20 }, 50)).toBe(20);
    expect(
      localOrchestrationPollDelayMs(
        {
          pollIntervalMs: 20,
          pollBackoff: { maxIntervalMs: 1000, multiplier: 10 },
        },
        500,
      ),
    ).toBe(1000);
    const configuration = localServiceConfiguration();
    let passes = 0;
    const handle = await startLocalOrchestrationService({
      configuration,
      store: memoryServiceStore(),
      tick: async () => {
        passes++;
        return "unchanged";
      },
    });
    handles.push(handle);
    await waitForServiceCondition(() => passes >= 4);
    expect(handle.status().pollDelayMs).toBe(20);
    for (const pollBackoff of [
      { maxIntervalMs: 10, multiplier: 2 },
      { maxIntervalMs: 80, multiplier: 1 },
      { maxIntervalMs: 80, multiplier: 11 },
      { maxIntervalMs: 3_600_001, multiplier: 2 },
    ])
      await expect(
        runLocalOrchestrationPass({
          configuration: { ...localServiceConfiguration(), pollBackoff },
          store: memoryServiceStore(),
          tick: async () => undefined,
        }),
      ).rejects.toThrow("invalid-service-configuration");
  });

  it("applies a stored configuration change during a long backoff wait without waiting out the ceiling", async () => {
    const store = memoryServiceStore();
    let current = {
      ...localServiceConfiguration(),
      pollBackoff: { maxIntervalMs: 60_000, multiplier: 10 },
    };
    expect(
      store.compareAndSwap("workspace:configuration", 0, current, {
        kind: "fixture-configuration",
        at: new Date().toISOString(),
      }),
    ).toBe(true);
    const revisions: number[] = [];
    let handle: LocalOrchestrationServiceHandle | undefined;
    handle = await startLocalOrchestrationService({
      configuration: current,
      store,
      reloadConfiguration: () => current,
      tick: async ({ configuration }) => {
        revisions.push(configuration.revision);
        return "unchanged";
      },
    });
    handles.push(handle);
    await waitForServiceCondition(
      () => (handle?.status().pollDelayMs ?? 0) >= 2_000,
    );
    const changedAt = performance.now();
    current = { ...current, revision: 2 };
    expect(
      store.compareAndSwap(
        "workspace:configuration",
        store.read("workspace:configuration").version,
        current,
        { kind: "fixture-configuration", at: new Date().toISOString() },
      ),
    ).toBe(true);
    await waitForServiceCondition(() => revisions.includes(2), 1_500);
    expect(performance.now() - changedAt).toBeLessThan(1_500);
  });

  it("settles beforeRelease work while still the owner, then releases even if it fails", async () => {
    const configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    const ownerKey = `service-owner/${orchestrationServiceDigest(configuration.id)}`;
    const observed: unknown[] = [];
    let release!: () => void;
    const handle = await startLocalOrchestrationService({
      configuration,
      store,
      tick: async () => undefined,
      beforeRelease: async () => {
        await new Promise<void>((resolve) => (release = resolve));
        observed.push((store.read(ownerKey).value as { state: string }).state);
        throw new Error("cleanup failed");
      },
    });
    handles.push(handle);
    let stopped = false;
    const stopping = handle.stop().then(() => (stopped = true));
    await waitForServiceCondition(() => release !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    expect((store.read(ownerKey).value as { state: string }).state).toBe(
      "active",
    );
    release();
    await stopping;
    expect(observed).toEqual(["active"]);
    expect(handle.status().state).toBe("stopped");
    expect((store.read(ownerKey).value as { state: string }).state).toBe(
      "released",
    );
  });

  it("persists pause and narrowed focus across restarts without expanding grants", async () => {
    const configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    let passes = 0;
    const tick = async () => {
      passes++;
    };
    const first = await startLocalOrchestrationService({
      configuration,
      store,
      tick,
    });
    handles.push(first);
    await waitForServiceCondition(() => passes > 0);
    first.updateFocus({
      ...configuration.focus,
      priorities: { app: 99 },
      maxConcurrency: 1,
    });
    expect(() =>
      first.updateFocus({ ...configuration.focus, mode: "execute" }),
    ).toThrow("focus-expansion");
    first.pause();
    await first.stop();
    const count = passes;
    const second = await startLocalOrchestrationService({
      configuration,
      store,
      tick,
    });
    handles.push(second);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(passes).toBe(count);
    expect(second.status().state).toBe("paused");
    expect(second.status().focus.maxConcurrency).toBe(1);
    second.resume();
    await waitForServiceCondition(() => passes > count);
  });

  it("fences stale tick stores and callbacks after a pass and focus change", async () => {
    const configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    let captured: LocalOrchestrationTickContext | undefined;
    const result = await runLocalOrchestrationPass({
      configuration,
      store,
      tick: async (context) => {
        captured = context;
      },
    });
    expect(result.state).toBe("stopped");
    expect(() =>
      captured!.store.compareAndSwap(
        "late",
        0,
        {},
        { kind: "late", at: new Date().toISOString() },
      ),
    ).toThrow("guard is stale");
    let effects = 0;
    expect(
      await captured!.operations.perform(
        { id: "late", intent: {}, projectId: "app", action: "discover" },
        async () => effects++,
      ),
    ).toMatchObject({ state: "blocked", diagnostic: "pass-cancelled" });
    expect(effects).toBe(0);
    expect(Object.isFrozen(captured!.configuration.focus.budgets)).toBe(true);
  });

  it.each(["deadline", "stop"])(
    "%s aborts admission and native settlement but retains ownership until callbacks settle",
    async (boundary) => {
      const configuration = localServiceConfiguration();
      configuration.focus.budgets.maxRuntimeMs =
        boundary === "deadline" ? 30 : 10000;
      const store = memoryServiceStore();
      let release!: () => void;
      let signal: AbortSignal | undefined;
      let settlementSignal: AbortSignal | undefined;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const handle = await startLocalOrchestrationService({
        configuration,
        store,
        tick: async (context) => {
          signal = context.signal;
          settlementSignal = context.settlementSignal;
          await blocked;
        },
      });
      handles.push(handle);
      await waitForServiceCondition(() => signal !== undefined);
      if (boundary === "stop") void handle.stop();
      await waitForServiceCondition(() => signal?.aborted === true);
      expect(settlementSignal?.aborted).toBe(true);
      await expect(
        runLocalOrchestrationPass({
          configuration,
          store,
          tick: async () => undefined,
        }),
      ).rejects.toThrow("service-already-owned");
      const stopping = handle.stop();
      expect(handle.status().state).toBe("stopping");
      release();
      await stopping;
      expect(handle.status().state).toBe("stopped");
    },
  );

  it("R1b drain waits for admitted fire-and-forget operations before releasing ownership", async () => {
    expect.assertions(35);
    const configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    const namespace = orchestrationServiceDigest(configuration.id);
    const ownerKey = `service-owner/${namespace}`;
    const ledgerKey = `service-operations/${namespace}`;
    const id = orchestrationServiceDigest("pending");
    const operationKey = `service-operation/${orchestrationServiceDigest([configuration.id, id])}`;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entries = 0;
    let completions = 0;
    let competingTicks = 0;
    let tickReturned = false;
    let context!: LocalOrchestrationTickContext;
    let admittedReservation: unknown;
    let admittedSignalAborted: boolean | undefined;
    let settlementAbortedAtCompletion: boolean | undefined;
    let operation: Promise<R1bResult> | undefined;
    const handle = await startLocalOrchestrationService({
      configuration,
      store,
      tick: async (captured) => {
        context = captured;
        operation = captured.operations.perform(
          { id: "pending", intent: {}, projectId: "app", action: "discover" },
          async (signal) => {
            entries++;
            admittedSignalAborted = signal.aborted;
            admittedReservation = store.read(operationKey);
            await pending;
            settlementAbortedAtCompletion = captured.settlementSignal?.aborted;
            completions++;
            return "drained-fixture";
          },
        );
        tickReturned = true;
      },
    });
    handles.push(handle);
    try {
      await waitForServiceCondition(() => entries === 1 && tickReturned);
      expect(admittedSignalAborted).toBe(false);
      expect(context.ownerId).not.toBe("");
      expect(context.passId).not.toBe("");
      expect(admittedReservation).toMatchObject({
        version: 1,
        value: { id, passId: context.passId, state: "reserved" },
      });
      expect(
        readOrchestrationOperationSummary(store, configuration.id),
      ).toEqual({
        reserved: 1,
        completed: 0,
      });
      expect(handle.status().passes).toBe(0);
      let stopCompleted = false;
      const stopped = handle.stop().then(() => {
        stopCompleted = true;
      });
      expect(context.signal.aborted).toBe(true);
      expect(context.settlementSignal?.aborted).toBe(true);
      const settlementAbortedBeforeRelease = context.settlementSignal?.aborted;
      const pendingOwner = store.read(ownerKey);
      expect(pendingOwner).toMatchObject({
        version: 1,
        value: { state: "active", ownerId: context.ownerId },
      });
      await expect(
        runLocalOrchestrationPass({
          configuration,
          store,
          tick: async () => {
            competingTicks++;
          },
        }),
      ).rejects.toThrow("service-already-owned");
      expect(competingTicks).toBe(0);
      expect(stopCompleted).toBe(false);
      expect(store.read(ownerKey)).toEqual(pendingOwner);
      expect(completions).toBe(0);
      release();
      const outcome = await operation;
      await stopped;
      expect(stopCompleted).toBe(true);
      expect(handle.status().state).toBe("stopped");
      expect(store.read(ownerKey)).toMatchObject({
        version: 2,
        value: { state: "released", ownerId: context.ownerId },
      });
      const tombstone = store.read(operationKey);
      expect(tombstone).toMatchObject({
        version: 2,
        value: { id, passId: context.passId, state: "completed" },
      });
      expect(store.read(ledgerKey)).toEqual({
        version: 2,
        value: { active: [], completed: 1 },
      });
      const events = store
        .events()
        .filter((event) => [ledgerKey, operationKey].includes(event.key));
      expect(events.map(({ key, version }) => ({ key, version }))).toEqual([
        { key: ledgerKey, version: 1 },
        { key: operationKey, version: 1 },
        { key: operationKey, version: 2 },
        { key: ledgerKey, version: 2 },
      ]);
      const releases = store
        .events()
        .filter((event) => event.kind === "service-released");
      expect(releases).toHaveLength(1);
      for (let index = 1; index < events.length; index++)
        expect(events[index]!.sequence).toBeGreaterThan(
          events[index - 1]!.sequence,
        );
      expect(releases[0]!.sequence).toBeGreaterThan(events[3]!.sequence);
      const observed: R1bObservation = {
        entries,
        completions,
        forbiddenCalls: competingTicks,
        ownerHeldWhilePending:
          (pendingOwner.value as { state: unknown } | null)?.state === "active",
        settlementAbortedBeforeRelease,
        settlementAbortedAtCompletion,
        outcome,
        operations: readOrchestrationOperationSummary(store, configuration.id),
        tombstoneState: (tombstone.value as { state: unknown }).state,
        eventKinds: events.map((event) => event.kind),
      };
      assertR1bObservation(observed, "drain");
      let rejectedControls = 0;
      for (const kind of [
        "service-operation-completed",
        "service-operation-settled",
      ]) {
        for (const eventKinds of [
          observed.eventKinds.filter((item) => item !== kind),
          [...observed.eventKinds, kind],
        ]) {
          expect(() =>
            assertR1bObservation({ ...observed, eventKinds }, "drain"),
          ).toThrow();
          rejectedControls++;
        }
      }
      expect(rejectedControls).toBe(4);
    } finally {
      release();
      await handle.stop();
    }
  });

  it("returns credential-free blocked diagnostics rather than pretending a failed pass succeeded", async () => {
    const configuration = localServiceConfiguration();
    const result = await runLocalOrchestrationPass({
      configuration,
      store: memoryServiceStore(),
      tick: async () => {
        throw new Error("secret-token-not-for-output");
      },
    });
    expect(result.state).toBe("blocked");
    expect(JSON.stringify(result)).not.toContain("secret-token");
    expect(result.passes).toBe(0);
  });

  it("R1b pause fences admission while admitted phases drain with uncertain acknowledgements", async () => {
    expect.assertions(54);
    const configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    const namespace = orchestrationServiceDigest(configuration.id);
    const ownerKey = `service-owner/${namespace}`;
    const ledgerKey = `service-operations/${namespace}`;
    const id = orchestrationServiceDigest("admitted-before-pause");
    const operationKey = `service-operation/${orchestrationServiceDigest([configuration.id, id])}`;
    const afterPauseKey = `service-operation/${orchestrationServiceDigest([configuration.id, orchestrationServiceDigest("after-pause")])}`;
    const request = {
      id: "admitted-before-pause",
      projectId: "app",
      action: "discover" as const,
      intent: {},
    };
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let context!: LocalOrchestrationTickContext;
    let entries = 0;
    let completions = 0;
    let ticks = 0;
    let calls = 0;
    let competingTicks = 0;
    let admittedReservation: unknown;
    let admittedSignalAborted: boolean | undefined;
    let settlementAbortedAtCompletion: boolean | undefined;
    let outcome: R1bResult | undefined;
    const handle = await startLocalOrchestrationService({
      configuration,
      store,
      tick: async (captured) => {
        ticks++;
        context = captured;
        outcome = await captured.operations.perform(request, async (signal) => {
          entries++;
          admittedSignalAborted = signal.aborted;
          admittedReservation = store.read(operationKey);
          await waiting;
          settlementAbortedAtCompletion = captured.settlementSignal?.aborted;
          completions++;
        });
      },
    });
    handles.push(handle);
    let successor: LocalOrchestrationServiceHandle | undefined;
    try {
      await waitForServiceCondition(() => entries === 1);
      expect(admittedSignalAborted).toBe(false);
      expect(context.ownerId).not.toBe("");
      expect(context.passId).not.toBe("");
      expect(admittedReservation).toMatchObject({
        version: 1,
        value: { id, passId: context.passId, state: "reserved" },
      });
      expect(
        readOrchestrationOperationSummary(store, configuration.id),
      ).toEqual({
        reserved: 1,
        completed: 0,
      });
      handle.pause();
      expect(context.signal.aborted).toBe(true);
      const settlementAbortedBeforeRelease = context.settlementSignal?.aborted;
      expect(settlementAbortedBeforeRelease).toBe(false);
      const beforeStaleWrite = store.read("stale-after-pause");
      const beforeStaleEvents = store.events();
      expect(() =>
        context.store.compareAndSwap(
          "stale-after-pause",
          0,
          {},
          { kind: "fixture", at: new Date().toISOString() },
        ),
      ).toThrow("guard is stale");
      expect(store.read("stale-after-pause")).toEqual(beforeStaleWrite);
      expect(store.events()).toEqual(beforeStaleEvents);
      expect(
        await context.operations.perform(
          { ...request, id: "after-pause" },
          async () => calls++,
        ),
      ).toEqual({ state: "blocked", diagnostic: "pass-cancelled" });
      expect(calls).toBe(0);
      expect(store.read(afterPauseKey)).toEqual({ version: 0, value: null });
      expect(store.events()).toEqual(beforeStaleEvents);
      const pendingOwner = store.read(ownerKey);
      expect(pendingOwner).toMatchObject({
        version: 1,
        value: { state: "active", ownerId: context.ownerId },
      });
      await expect(
        runLocalOrchestrationPass({
          configuration,
          store,
          tick: async () => {
            competingTicks++;
          },
        }),
      ).rejects.toThrow("service-already-owned");
      expect(competingTicks).toBe(0);
      expect(store.read(ownerKey)).toEqual(pendingOwner);
      expect(completions).toBe(0);
      release();
      await waitForServiceCondition(() => handle.status().passes === 1);
      expect(context.settlementSignal?.aborted).toBe(true);
      expect(handle.status().state).toBe("paused");
      expect(store.read(ownerKey)).toEqual(pendingOwner);
      expect(store.read(operationKey)).toEqual(admittedReservation);
      expect(store.read(ledgerKey)).toMatchObject({
        version: 1,
        value: { active: [{ id, passId: context.passId }], completed: 0 },
      });
      const events = store
        .events()
        .filter((event) => [ledgerKey, operationKey].includes(event.key));
      expect(events.map(({ key, version }) => ({ key, version }))).toEqual([
        { key: ledgerKey, version: 1 },
        { key: operationKey, version: 1 },
      ]);
      expect(events[1]!.sequence).toBeGreaterThan(events[0]!.sequence);
      const observed: R1bObservation = {
        entries,
        completions,
        forbiddenCalls: calls + competingTicks,
        ownerHeldWhilePending:
          (pendingOwner.value as { state: unknown } | null)?.state === "active",
        settlementAbortedBeforeRelease,
        settlementAbortedAtCompletion,
        outcome,
        operations: readOrchestrationOperationSummary(store, configuration.id),
        tombstoneState: (store.read(operationKey).value as { state: unknown })
          .state,
        eventKinds: events.map((event) => event.kind),
      };
      assertR1bObservation(observed, "pause");
      let rejectedControls = 0;
      for (const altered of [
        { ...observed, entries: 0 },
        { ...observed, forbiddenCalls: 1 },
        { ...observed, ownerHeldWhilePending: false },
        { ...observed, settlementAbortedBeforeRelease: true },
        { ...observed, outcome: { state: "ready" as const, value: undefined } },
      ]) {
        expect(() => assertR1bObservation(altered, "pause")).toThrow();
        rejectedControls++;
      }
      expect(rejectedControls).toBe(5);
      await new Promise((resolve) =>
        setTimeout(resolve, configuration.pollIntervalMs),
      );
      expect(ticks).toBe(1);
      expect(handle.status().passes).toBe(1);
      expect(() =>
        reconcileOrchestrationOperation({
          store,
          workspaceId: configuration.id,
          operationId: request.id,
          evidenceDigest: "a".repeat(64),
        }),
      ).toThrow("stop-service-before-host-reconciliation");
      expect(store.read(operationKey)).toEqual(admittedReservation);
      await handle.stop();
      expect(store.read(ownerKey)).toMatchObject({
        version: 2,
        value: { state: "released", ownerId: context.ownerId },
      });
      reconcileOrchestrationOperation({
        store,
        workspaceId: configuration.id,
        operationId: request.id,
        evidenceDigest: "a".repeat(64),
      });
      expect(
        readOrchestrationOperationSummary(store, configuration.id),
      ).toEqual({
        reserved: 0,
        completed: 1,
      });
      expect(store.read(operationKey)).toMatchObject({
        version: 2,
        value: { state: "reconciled", evidenceDigest: "a".repeat(64) },
      });
      const replayResults: R1bResult[] = [];
      let replayEvaluations = 0;
      successor = await startLocalOrchestrationService({
        configuration,
        store,
        tick: async (next) => {
          for (const intent of [{}, { changed: true }]) {
            replayResults.push(
              await next.operations.perform(
                { ...request, intent },
                async () => calls++,
              ),
            );
            replayEvaluations++;
          }
        },
      });
      handles.push(successor);
      expect(successor.status().state).toBe("paused");
      expect(store.read(`service-control/${namespace}`).value).toMatchObject({
        paused: true,
      });
      await new Promise((resolve) =>
        setTimeout(resolve, configuration.pollIntervalMs),
      );
      expect(replayEvaluations).toBe(0);
      const beforeReplayEvents = store
        .events()
        .filter((event) => [ledgerKey, operationKey].includes(event.key));
      successor.resume();
      await waitForServiceCondition(() => replayEvaluations === 2);
      await successor.stop();
      expect(replayResults).toEqual([
        {
          state: "blocked",
          diagnostic:
            "reserved-outcome: reconcile canonical evidence; do not retry",
        },
        {
          state: "blocked",
          diagnostic: "operation-identity-conflicts-with-reserved-intent",
        },
      ]);
      expect(replayEvaluations).toBe(2);
      expect(calls).toBe(0);
      expect(entries).toBe(1);
      expect(completions).toBe(1);
      expect(
        store
          .events()
          .filter((event) => [ledgerKey, operationKey].includes(event.key)),
      ).toEqual(beforeReplayEvents);
    } finally {
      release();
      await handle.stop();
      await successor?.stop();
    }
  });

  it("refuses a foreign-host ownership record rather than stealing it on timeout", async () => {
    const configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    store.compareAndSwap(
      `service-owner/${orchestrationServiceDigest(configuration.id)}`,
      0,
      {
        state: "active",
        ownerId: "foreign",
        pid: 2147483647,
        hostname: "not-this-host-fixture",
      },
      { kind: "fixture", at: new Date().toISOString() },
    );
    await expect(
      startLocalOrchestrationService({
        configuration,
        store,
        tick: async () => undefined,
      }),
    ).rejects.toThrow("foreign-host");
  });

  it("atomically fences changed configuration and reloads a trusted revision before the next pass", async () => {
    let configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    const configKey = "workspace:configuration";
    const event = { kind: "fixture", at: new Date().toISOString() };
    store.compareAndSwap(configKey, 0, configuration, event);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const contexts: LocalOrchestrationTickContext[] = [];
    const handle = await startLocalOrchestrationService({
      configuration,
      store,
      reloadConfiguration: () => configuration,
      tick: async (context) => {
        contexts.push(context);
        if (contexts.length === 1) await waiting;
      },
    });
    handles.push(handle);
    configuration = {
      ...configuration,
      revision: 2,
      focus: { ...configuration.focus, priorities: { app: 10 } },
    };
    store.compareAndSwap(configKey, 1, configuration, event);
    let effects = 0;
    await expect(
      contexts[0]!.operations.perform(
        {
          id: "stale-config-action",
          projectId: "app",
          action: "discover",
          intent: {},
        },
        async () => effects++,
      ),
    ).rejects.toThrow("guard is stale");
    expect(effects).toBe(0);
    release();
    await waitForServiceCondition(() => contexts.length >= 2);
    expect(contexts[1]!.configuration.revision).toBe(2);
    expect(contexts[1]!.configuration.focus.priorities.app).toBe(10);
  });

  it("reports failed ownership release as blocked instead of success", async () => {
    const configuration = localServiceConfiguration();
    const store = memoryServiceStore();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handle = await startLocalOrchestrationService({
      configuration,
      store,
      tick: async () => waiting,
    });
    handles.push(handle);
    const key = `service-owner/${orchestrationServiceDigest(configuration.id)}`;
    const owner = store.read(key);
    store.compareAndSwap(
      key,
      owner.version,
      {
        state: "active",
        ownerId: "replacement-fixture",
        pid: process.pid,
        hostname: "replacement-host",
      },
      { kind: "fixture", at: new Date().toISOString() },
    );
    const stopped = handle.stop();
    release();
    await stopped;
    expect(handle.status().state).toBe("blocked");
    expect(handle.status().diagnostic).toContain(
      "failure-evidence-unacknowledged",
    );
    expect(handle.status().failureEvidence).toBe("unacknowledged");
    expect(handle.status().lastFailure?.phase).toBe("release");
  });
});
