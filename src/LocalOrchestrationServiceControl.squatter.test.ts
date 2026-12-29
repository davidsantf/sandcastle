import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createControlDirectory,
  writeNewControlFile,
} from "./LocalOrchestrationControlFiles.js";
import { orchestrationServiceDigest } from "./OrchestrationOperations.js";
import {
  startLocalOrchestrationControlChannel,
  sendLocalOrchestrationControl,
} from "./LocalOrchestrationServiceControl.js";
import {
  startLocalOrchestrationService,
  type LocalOrchestrationServiceHandle,
} from "./LocalOrchestrationService.js";
import {
  closeMemoryServiceStores,
  localServiceConfiguration,
  memoryServiceStore,
} from "./LocalOrchestrationServiceTestSupport.js";

const forced = vi.hoisted(() => ({ next: [] as string[] }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const randomUUID = () => forced.next.shift() ?? actual.randomUUID();
  return { ...actual, default: { ...actual, randomUUID }, randomUUID };
});
const { randomUUID } =
  await vi.importActual<typeof import("node:crypto")>("node:crypto");

const folders: string[] = [];
const handles: LocalOrchestrationServiceHandle[] = [];
const channels: { close(): Promise<void> }[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  forced.next = [];
  for (const child of children.splice(0))
    if (child.exitCode === null) child.kill();
  for (const channel of channels.splice(0)) await channel.close();
  for (const handle of handles.splice(0)) await handle.stop();
  closeMemoryServiceStores();
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

const folder = () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "sandcastle-squat-"));
  folders.push(directory);
  const controls = path.join(directory, "controls");
  createControlDirectory(controls);
  return controls;
};

function lines(child: ChildProcess) {
  const seen: string[] = [];
  let buffer = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      seen.push(buffer.slice(0, newline).trim());
      buffer = buffer.slice(newline + 1);
    }
  });
  return async (predicate: (line: string) => boolean) => {
    const end = Date.now() + 10_000;
    while (!seen.some(predicate)) {
      if (Date.now() >= end) throw new Error(`child-timeout: ${seen}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return seen.find(predicate)!;
  };
}

// A separate OS process that holds the pipe name and counts connections.
async function squatter(endpoint: string) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const net=require("node:net");let n=0;
       const s=net.createServer(c=>{n++;c.destroy()});
       s.on("error",e=>{process.stdout.write("error="+e.code+"\\n");process.exit(1)});
       s.listen(process.argv[1],()=>process.stdout.write("ready\\n"));
       process.stdin.on("data",()=>{process.stdout.write("connections="+n+"\\n");s.close(()=>process.exit(0))});`,
      endpoint,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  children.push(child);
  const next = lines(child);
  expect(
    await next((line) => line === "ready" || line.startsWith("error=")),
  ).toBe("ready");
  return {
    async release() {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.stdin!.write("report\n");
      const report = await next((line) => line.startsWith("connections="));
      await exited;
      return Number(report.slice("connections=".length));
    },
  };
}

async function listenFromAnotherProcess(endpoint: string) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const s=require("node:net").createServer();
       s.on("error",e=>{process.stdout.write("result="+e.code+"\\n");process.exit(0)});
       s.listen(process.argv[1],()=>{process.stdout.write("result=LISTENING\\n");s.close(()=>process.exit(0))});`,
      endpoint,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  children.push(child);
  const line = await lines(child)((value) => value.startsWith("result="));
  return line.slice("result=".length);
}

async function service() {
  const configuration = localServiceConfiguration();
  const handle = await startLocalOrchestrationService({
    configuration,
    store: memoryServiceStore(),
    tick: async () => undefined,
  });
  handles.push(handle);
  return {
    handle,
    options: { directory: folder(), workspaceId: configuration.id },
  };
}

describe.skipIf(process.platform !== "win32")(
  "control channel pipe-name pre-claim and exclusivity (Windows named pipes only; POSIX unqualified)",
  () => {
    it("fails closed on a pre-claimed pipe name without publishing a descriptor", async () => {
      const { handle, options } = await service();
      const nonce = randomUUID();
      const squat = await squatter(`\\\\.\\pipe\\sandcastle-${nonce}`);
      forced.next = [nonce];
      await expect(
        startLocalOrchestrationControlChannel(handle, options),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(readdirSync(options.directory)).toEqual([]);
      expect(await squat.release()).toBe(0);
    }, 60_000);

    it("leaves a prior owner's descriptor byte-identical when the name is pre-claimed", async () => {
      const { handle, options } = await service();
      const descriptor = path.join(
        options.directory,
        `${orchestrationServiceDigest(options.workspaceId)}.control.json`,
      );
      writeNewControlFile(
        descriptor,
        JSON.stringify({
          endpoint: `\\\\.\\pipe\\sandcastle-${randomUUID()}`,
          secret: "a".repeat(64),
          ownerId: "prior-closed-owner",
        }),
      );
      const before = readFileSync(descriptor);
      const nonce = randomUUID();
      const squat = await squatter(`\\\\.\\pipe\\sandcastle-${nonce}`);
      forced.next = [nonce];
      await expect(
        startLocalOrchestrationControlChannel(handle, options),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(readdirSync(options.directory)).toEqual([
        path.basename(descriptor),
      ]);
      expect(readFileSync(descriptor).equals(before)).toBe(true);
      expect(await squat.release()).toBe(0);
    }, 60_000);

    it("starts on the same name once released and keeps it exclusive while live", async () => {
      const { handle, options } = await service();
      const nonce = randomUUID();
      const endpoint = `\\\\.\\pipe\\sandcastle-${nonce}`;
      const squat = await squatter(endpoint);
      forced.next = [nonce];
      await expect(
        startLocalOrchestrationControlChannel(handle, options),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(await squat.release()).toBe(0);

      forced.next = [nonce];
      channels.push(
        await startLocalOrchestrationControlChannel(handle, options),
      );
      const [filename] = readdirSync(options.directory);
      expect(
        JSON.parse(
          readFileSync(path.join(options.directory, filename!), "utf8"),
        ).endpoint,
      ).toBe(endpoint);
      const ownerId = handle.status().ownerId;
      expect(
        (await sendLocalOrchestrationControl(options, { action: "status" }))
          .ownerId,
      ).toBe(ownerId);

      expect(await listenFromAnotherProcess(endpoint)).toBe("EADDRINUSE");
      expect(
        (await sendLocalOrchestrationControl(options, { action: "status" }))
          .ownerId,
      ).toBe(ownerId);
    }, 60_000);
  },
);
