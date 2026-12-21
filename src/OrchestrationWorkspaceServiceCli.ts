import { Command, Options } from "@effect/cli";
import { Effect, Option } from "effect";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import {
  OrchestrationWorkspaceStore,
  readWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import type { WorkspaceConfiguration } from "./OrchestrationWorkspaceContract.js";
import {
  startLocalOrchestrationService,
  runLocalOrchestrationPass,
  readLocalOrchestrationFailure,
  readLocalOrchestrationOwnerState,
  type LocalOrchestrationServiceStatus,
} from "./LocalOrchestrationService.js";
import {
  startLocalOrchestrationControlChannel,
  sendLocalOrchestrationControl,
  createLocalOrchestrationStartupArtifact,
  type LocalOrchestrationControlCommand,
} from "./LocalOrchestrationServiceControl.js";
import {
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
} from "./OrchestrationOperations.js";
import { workspaceFocusSchema } from "./OrchestrationWorkspaceContract.js";
import type { WorkspaceNativeTickContext } from "./OrchestrationNativeDispatch.js";
import {
  podmanWorkerCleanupFromEnv,
  podmanWorkspaceWorkerScope,
  startPodmanWorkerCleanup,
  type PodmanWorkerCleanupHandle,
} from "./sandboxes/podman.js";

type WorkspaceTick = (context: WorkspaceNativeTickContext) => Promise<unknown>;
const database = Options.text("database");
const controlDirectory = Options.text("control-directory").pipe(
  Options.optional,
);
export const workspacePassKey = (id: string) =>
  `workspace-pass/${orchestrationServiceDigest(id)}`;
/** Durable random identity that scopes this journal's Podman workers. */
export function podmanWorkerJournalId(
  store: OrchestrationWorkspaceStore,
  workspaceId: string,
): string {
  const key = `podman-worker-scope/${orchestrationServiceDigest(workspaceId)}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const record = store.read(key);
    const value = record.value as { journalId?: unknown } | null;
    if (value !== null) {
      if (
        typeof value !== "object" ||
        typeof value.journalId !== "string" ||
        !/^[0-9a-f-]{36}$/.test(value.journalId)
      )
        throw new Error("invalid-podman-worker-scope: inspect journal");
      return value.journalId;
    }
    const journalId = randomUUID();
    if (
      store.compareAndSwap(
        key,
        record.version,
        { journalId },
        { kind: "podman-worker-scope-created", at: new Date().toISOString() },
      )
    )
      return journalId;
  }
  throw new Error("podman-worker-scope-conflict");
}
const controlOptions = (
  filename: string,
  configuration: WorkspaceConfiguration,
  directory: Option.Option<string>,
) => ({
  workspaceId: configuration.id,
  directory: path.resolve(
    Option.getOrElse(directory, () =>
      path.join(
        path.dirname(path.resolve(filename)),
        `.${configuration.id}-control`,
      ),
    ),
  ),
});
const withStore = (
  filename: string,
  action: (
    store: OrchestrationWorkspaceStore,
    configuration: WorkspaceConfiguration,
  ) => Promise<unknown> | unknown,
) =>
  Effect.tryPromise(async () => {
    const store = new OrchestrationWorkspaceStore(path.resolve(filename));
    try {
      console.log(
        JSON.stringify(
          await action(store, readWorkspaceConfiguration(store)),
          null,
          2,
        ),
      );
    } finally {
      store.close();
    }
  });
const recoveryGuidance = (status: LocalOrchestrationServiceStatus) =>
  status.state !== "blocked"
    ? undefined
    : status.failureEvidence === "unacknowledged"
      ? "Failure evidence was not acknowledged. Verify journal storage and ownership offline; do not retry effects based on this status."
      : status.lastFailure?.phase === "configuration"
        ? "Stop, inspect workspace events and validate setup; migrate additive defaults if needed, then restart. Do not edit retained history."
        : "Inspect retained phase/cause, scoped authentication and host dependencies. Reconcile unresolved effects using independent evidence before restarting; never delete reservations.";

export function createWorkspaceServiceCommands(tick: WorkspaceTick) {
  const tracked: WorkspaceTick = async (context) => {
    const result = await tick(context);
    if (!result || typeof result !== "object")
      throw new Error("workspace tick did not return explicit pass evidence");
    const key = workspacePassKey(context.configuration.id);
    const current = context.store.read(key);
    const value = {
      configurationRevision: context.configuration.revision,
      passId: context.passId,
      at: new Date().toISOString(),
      result,
    };
    if (
      !context.store.compareAndSwap(key, current.version, value, {
        kind: "workspace-pass",
        at: value.at,
      })
    )
      throw new Error("workspace pass evidence conflict");
    return result;
  };
  const run = Command.make("run", { database }, (args) =>
    withStore(args.database, async (store, configuration) => {
      const status = await runLocalOrchestrationPass({
        configuration,
        store,
        tick: (context) =>
          tracked({ ...context, journalPath: path.resolve(args.database) }),
      });
      const lastPass = store.read(workspacePassKey(configuration.id)).value;
      if (
        status.state === "blocked" ||
        !lastPass ||
        (typeof lastPass === "object" &&
          "result" in lastPass &&
          lastPass.result &&
          typeof lastPass.result === "object" &&
          "status" in lastPass.result &&
          ["blocked", "partial"].includes(String(lastPass.result.status)))
      )
        process.exitCode = 2;
      return { service: status, lastPass, recovery: recoveryGuidance(status) };
    }),
  );
  const start = (restart: boolean) =>
    Command.make(
      restart ? "restart" : "start",
      { database, controlDirectory },
      (args) =>
        withStore(args.database, async (store, configuration) => {
          const control = controlOptions(
            args.database,
            configuration,
            args.controlDirectory,
          );
          const cleanupSettings = podmanWorkerCleanupFromEnv();
          if (
            restart &&
            readLocalOrchestrationOwnerState(store, configuration.id) ===
              "active"
          )
            await sendLocalOrchestrationControl(control, { action: "stop" });
          const controller = new AbortController();
          const cancel = () => controller.abort();
          process.once("SIGINT", cancel);
          process.once("SIGTERM", cancel);
          let service:
            | Awaited<ReturnType<typeof startLocalOrchestrationService>>
            | undefined;
          let channel:
            | Awaited<ReturnType<typeof startLocalOrchestrationControlChannel>>
            | undefined;
          let lastNotification: string | undefined;
          let cleanup: PodmanWorkerCleanupHandle | undefined;
          try {
            service = await startLocalOrchestrationService({
              configuration,
              store,
              tick: async (context) => {
                const result = await tracked({
                  ...context,
                  journalPath: path.resolve(args.database),
                });
                const summary = JSON.stringify(result);
                if (summary !== lastNotification) {
                  console.log(
                    JSON.stringify({
                      event: "workspace-pass",
                      configurationRevision: context.configuration.revision,
                      passId: context.passId,
                      result,
                    }),
                  );
                  lastNotification = summary;
                }
                return result;
              },
              signal: controller.signal,
              reloadConfiguration: () => readWorkspaceConfiguration(store),
              beforeRelease: async () => {
                await cleanup?.stop();
              },
            });
            if (service.status().state !== "blocked") {
              channel = await startLocalOrchestrationControlChannel(
                service,
                control,
              );
              if (service.status().state !== "blocked") {
                if (cleanupSettings) {
                  const owned = service;
                  cleanup = startPodmanWorkerCleanup({
                    scope: podmanWorkspaceWorkerScope(
                      configuration.id,
                      podmanWorkerJournalId(store, configuration.id),
                    ),
                    intervalMs: cleanupSettings.intervalMs,
                    isOwner: () =>
                      ["idle", "running", "paused"].includes(
                        owned.status().state,
                      ),
                    onRemoved: (removed) =>
                      console.log(
                        JSON.stringify({
                          event: "podman-worker-cleanup",
                          workspaceId: configuration.id,
                          removed,
                        }),
                      ),
                    onError: (error) =>
                      console.error(
                        JSON.stringify({
                          event: "podman-worker-cleanup-failed",
                          workspaceId: configuration.id,
                          error:
                            error instanceof Error
                              ? error.message
                              : String(error),
                        }),
                      ),
                  });
                  await Promise.race([cleanup.firstRun, service.done]);
                }
                if (
                  ["idle", "running", "paused"].includes(service.status().state)
                )
                  console.log(
                    JSON.stringify({
                      event: "service-ready",
                      workspaceId: configuration.id,
                      status: service.status(),
                    }),
                  );
              }
            }
            await service.done;
            const status = service.status();
            if (status.state === "blocked") process.exitCode = 2;
            return {
              service: status,
              lastPass: store.read(workspacePassKey(configuration.id)).value,
              recovery: recoveryGuidance(status),
            };
          } finally {
            process.removeListener("SIGINT", cancel);
            process.removeListener("SIGTERM", cancel);
            await cleanup?.stop();
            await service?.stop();
            await channel?.close();
          }
        }),
    );
  const control = (action: "status" | "pause" | "resume" | "stop") =>
    Command.make(action, { database, controlDirectory }, (args) =>
      withStore(args.database, async (store, configuration) => {
        const owner = readLocalOrchestrationOwnerState(store, configuration.id);
        if (action === "status" && owner !== "active")
          return {
            state: owner === "dead" ? "crashed" : "not-running",
            owner,
            operations: readOrchestrationOperationSummary(
              store,
              configuration.id,
            ),
            lastFailure: readLocalOrchestrationFailure(store, configuration.id),
            lastPass: store.read(workspacePassKey(configuration.id)).value,
          };
        const status = await sendLocalOrchestrationControl(
          controlOptions(args.database, configuration, args.controlDirectory),
          { action } satisfies LocalOrchestrationControlCommand,
        );
        if (status.state === "blocked") process.exitCode = 2;
        return {
          service: status,
          lastPass: store.read(workspacePassKey(configuration.id)).value,
          recovery: recoveryGuidance(status),
        };
      }),
    );
  const narrowFocus = Command.make(
    "narrow-focus",
    { database, controlDirectory, file: Options.text("file") },
    (args) =>
      withStore(args.database, async (_store, configuration) => {
        const filename = path.resolve(args.file);
        if (
          !fs.statSync(filename).isFile() ||
          fs.statSync(filename).size > 1_048_576
        )
          throw new Error(
            "focus input must be a regular JSON file up to 1 MiB",
          );
        const focus = workspaceFocusSchema.parse(
          JSON.parse(fs.readFileSync(filename, "utf8")),
        );
        return sendLocalOrchestrationControl(
          controlOptions(args.database, configuration, args.controlDirectory),
          { action: "focus", focus },
        );
      }),
  );
  const startup = Command.make(
    "startup",
    { database, controlDirectory },
    (args) =>
      withStore(args.database, (_store, configuration) => {
        if (!process.argv[1])
          throw new Error("compiled CLI entrypoint path unavailable");
        const control = controlOptions(
          args.database,
          configuration,
          args.controlDirectory,
        );
        return createLocalOrchestrationStartupArtifact({
          executable: process.execPath,
          args: [
            path.resolve(process.argv[1]),
            "orchestrate",
            "workspace",
            "start",
            "--database",
            path.resolve(args.database),
            "--control-directory",
            control.directory,
          ],
          workingDirectory: path.dirname(path.resolve(args.database)),
        });
      }),
  );
  return [
    run,
    start(false),
    start(true),
    control("status"),
    control("pause"),
    control("resume"),
    control("stop"),
    narrowFocus,
    startup,
  ];
}
