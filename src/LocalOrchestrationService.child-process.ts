import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { noSandbox } from "./sandboxes/no-sandbox.js";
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
      async (signal) => {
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
        if (mode === "crash-job") {
          // The production Windows path: a worker in the verified Job Object,
          // with a detached grandchild that a plain tree kill would miss.
          const sandbox = await noSandbox().create({
            worktreePath: path.dirname(marker),
            env: {},
          });
          const pids = JSON.stringify(`${marker}.pids`);
          const script = `const fs=require("node:fs");const g=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",detached:true});g.unref();fs.writeFileSync(${pids},process.pid+" "+g.pid);console.log("ready");setInterval(()=>{},1000);`;
          await new Promise<void>((resolve, reject) => {
            sandbox.execFile!(process.execPath, ["-e", script], {
              signal,
              timeoutMs: 600_000,
              onLine: (line) => {
                if (line === "ready") resolve();
              },
            }).then(() => reject(new Error("job-worker-settled")), reject);
          });
        }
        process.stdout.write("effect-started\n");
        if (
          mode === "crash" ||
          mode === "pid-1-crash" ||
          mode === "crash-worker" ||
          mode === "crash-job"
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
