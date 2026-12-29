import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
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

const folders: string[] = [];
const handles: LocalOrchestrationServiceHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  closeMemoryServiceStores();
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function root(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "sandcastle-alias-"));
  folders.push(directory);
  return directory;
}

async function service() {
  const configuration = localServiceConfiguration();
  const handle = await startLocalOrchestrationService({
    configuration,
    store: memoryServiceStore(),
    tick: async () => undefined,
  });
  handles.push(handle);
  return { handle, workspaceId: configuration.id };
}

function link(target: string, alias: string, type: "junction" | "file") {
  try {
    symlinkSync(target, alias, type);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform !== "win32")(
  "control path aliases (Windows only; POSIX unqualified)",
  () => {
    it.each([
      ["relative", () => `sandcastle-relative-${randomUUID()}\\controls`],
      [
        "UNC",
        () => `\\\\sandcastle-unreachable.invalid\\share\\${randomUUID()}`,
      ],
      ["extended-length", () => `\\\\?\\${path.join(root(), "controls")}`],
    ])(
      "refuses a %s control directory before creating anything",
      async (_kind, make) => {
        const directory = make();
        const { handle, workspaceId } = await service();
        const options = { directory, workspaceId };
        await expect(
          startLocalOrchestrationControlChannel(handle, options),
        ).rejects.toThrow(
          "control-directory-must-be-absolute-and-machine-local",
        );
        await expect(
          sendLocalOrchestrationControl(options, { action: "status" }),
        ).rejects.toThrow(
          "control-directory-must-be-absolute-and-machine-local",
        );
        if (!directory.startsWith("\\\\"))
          expect(existsSync(path.resolve(directory))).toBe(false);
        else if (directory.startsWith("\\\\?\\"))
          expect(existsSync(directory.slice(4))).toBe(false);
      },
      30_000,
    );

    it("refuses a junction alias of a private control directory", async (context) => {
      const base = root();
      const real = path.join(base, "controls");
      createControlDirectory(real);
      const alias = path.join(base, "alias");
      if (!link(real, alias, "junction"))
        return context.skip("junction creation unavailable on this host");
      const { handle, workspaceId } = await service();
      const options = { directory: alias, workspaceId };
      await expect(
        startLocalOrchestrationControlChannel(handle, options),
      ).rejects.toThrow("control-directory-must-be-canonical");
      await expect(
        sendLocalOrchestrationControl(options, { action: "status" }),
      ).rejects.toThrow("control-directory-must-be-canonical");
      expect(readdirSync(real)).toEqual([]);
    }, 30_000);

    it("refuses a symlinked descriptor without replacing or deleting it", async (context) => {
      const directory = path.join(root(), "controls");
      createControlDirectory(directory);
      const { handle, workspaceId } = await service();
      const target = path.join(directory, "elsewhere.json");
      writeNewControlFile(
        target,
        JSON.stringify({
          endpoint: `\\\\.\\pipe\\sandcastle-${randomUUID()}`,
          secret: "a".repeat(64),
          ownerId: "symlink-target",
        }),
      );
      const before = readFileSync(target);
      const descriptor = path.join(
        directory,
        `${orchestrationServiceDigest(workspaceId)}.control.json`,
      );
      if (!link(target, descriptor, "file"))
        return context.skip("file symlink creation unavailable on this host");
      const options = { directory, workspaceId };
      await expect(
        sendLocalOrchestrationControl(options, { action: "status" }),
      ).rejects.toThrow("control-path-must-not-be-a-symlink");
      await expect(
        startLocalOrchestrationControlChannel(handle, options),
      ).rejects.toThrow("control-path-must-not-be-a-symlink");
      expect(lstatSync(descriptor).isSymbolicLink()).toBe(true);
      expect(readFileSync(target).equals(before)).toBe(true);
      expect(readdirSync(directory).sort()).toEqual(
        [path.basename(descriptor), "elsewhere.json"].sort(),
      );
    }, 30_000);
  },
);
