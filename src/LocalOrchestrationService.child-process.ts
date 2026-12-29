import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import {
  OrchestrationWorkspaceStore,
  readWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import { startLocalOrchestrationService } from "./LocalOrchestrationService.js";
import { startLocalOrchestrationControlChannel } from "./LocalOrchestrationServiceControl.js";

const [filename, directory, marker, mode] = process.argv.slice(2);
if (!filename || !directory || !marker)
  throw new Error("local-service-child-requires-fixture-paths");
if (mode?.startsWith("pid-1"))
  Object.defineProperty(process, "pid", { value: 1 });
const store = new OrchestrationWorkspaceStore(filename);
const configuration = readWorkspaceConfiguration(store);
const handle = await startLocalOrchestrationService({
  configuration,
  store,
  reloadConfiguration: () => readWorkspaceConfiguration(store),
  tick: async (context) => {
    const outcome = await context.operations.perform(
      {
        id: "fixture-effect:account:app:target:one",
        projectId: "app",
        action: "discover",
        intent: { fixture: "one" },
      },
      async () => {
        appendFileSync(marker, "effect\n");
        if (mode === "crash-worker") {
          // An owned worker that outlives its coordinator, like an orphaned CLI.
          const worker = spawn(
            process.execPath,
            [
              "-e",
              "setInterval(() => require('node:fs').appendFileSync(process.argv[1], 'beat\\n'), 50)",
              `${marker}.worker`,
            ],
            { stdio: "ignore", windowsHide: true },
          );
          process.stdout.write(`worker-pid:${worker.pid}\n`);
        }
        process.stdout.write("effect-started\n");
        if (
          mode === "crash" ||
          mode === "pid-1-crash" ||
          mode === "crash-worker"
        )
          await new Promise<void>(() => undefined);
        return "fixture-receipt";
      },
    );
    process.stdout.write(`pass-${outcome.state}\n`);
  },
});
const channel = await startLocalOrchestrationControlChannel(handle, {
  directory,
  workspaceId: configuration.id,
});
process.stdout.write("service-ready\n");
const cancel = () => {
  void handle.stop();
};
process.on("SIGTERM", cancel);
process.on("SIGINT", cancel);
await handle.done;
await channel.close();
store.close();
