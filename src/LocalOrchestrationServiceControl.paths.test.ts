import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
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

    describe("long control paths fail closed with a length diagnostic", () => {
      const descriptorName = (workspaceId: string) =>
        `${orchestrationServiceDigest(workspaceId)}.control.json`;
      const sized = (length: number) => {
        const base = root();
        const directory = path.join(base, "d".repeat(length - base.length - 1));
        expect(directory.length).toBe(length);
        return directory;
      };
      const acl = (directory: string) =>
        execFileSync("icacls", [`\\\\?\\${directory}`], { encoding: "utf8" });
      const refusedForLength = async (
        handle: LocalOrchestrationServiceHandle,
        options: { directory: string; workspaceId: string },
      ) => {
        const descriptorLength = path.join(
          path.resolve(options.directory),
          descriptorName(options.workspaceId),
        ).length;
        expect(descriptorLength).toBeGreaterThanOrEqual(260);
        for (const attempt of [
          () => startLocalOrchestrationControlChannel(handle, options),
          () => sendLocalOrchestrationControl(options, { action: "status" }),
        ]) {
          const error: Error = await attempt().then(
            () => {
              throw new Error("expected a length refusal");
            },
            (reason: Error) => reason,
          );
          expect(error.message).toMatch(/^control-path-too-long: /);
          expect(error.message).toContain(
            `would be ${descriptorLength} characters (control directory ${path.resolve(options.directory).length})`,
          );
          expect(error.message).toContain("260-character limit");
          expect(error.message).toContain(
            `choose a shorter control directory of at most ${258 - descriptorName(options.workspaceId).length} characters`,
          );
          expect(error.message).not.toMatch(
            /icacls|grant|inherit|everyone|disable|weaken|relax|turn off/i,
          );
        }
      };

      it("refuses a missing long control directory before creating any part of it", async () => {
        const base = root();
        const first = path.join(base, `segment-0-${"x".repeat(40)}`);
        const directory = path.join(
          first,
          ...Array.from(
            { length: 5 },
            (_, index) => `segment-${index + 1}-${"x".repeat(40)}`,
          ),
          "controls",
        );
        expect(directory.length).toBeGreaterThan(260);
        const { handle, workspaceId } = await service();
        await refusedForLength(handle, { directory, workspaceId });
        expect(existsSync(first)).toBe(false);
        expect(readdirSync(base)).toEqual([]);
      }, 30_000);

      it("refuses an existing owner-only long control directory without writing or changing its ACL", async () => {
        const directory = path.join(
          root(),
          ...Array.from(
            { length: 6 },
            (_, index) => `segment-${index}-${"x".repeat(40)}`,
          ),
          "controls",
        );
        expect(directory.length).toBeGreaterThan(260);
        mkdirSync(directory, { recursive: true });
        const user = execFileSync("whoami", { encoding: "utf8" }).trim();
        execFileSync("icacls", [
          `\\\\?\\${directory}`,
          "/inheritance:r",
          "/grant:r",
          `${user}:(OI)(CI)F`,
        ]);
        const before = acl(directory);
        const { handle, workspaceId } = await service();
        await refusedForLength(handle, { directory, workspaceId });
        expect(readdirSync(directory)).toEqual([]);
        expect(acl(directory)).toBe(before);
      }, 30_000);

      it("refuses a private directory whose descriptor would not fit instead of publishing an unusable descriptor", async () => {
        const { handle, workspaceId } = await service();
        const directory = sized(260 - 1 - descriptorName(workspaceId).length);
        createControlDirectory(directory);
        const before = acl(directory);
        await refusedForLength(handle, { directory, workspaceId });
        // A drive-less spelling is shorter as written but not as addressed.
        const driveLess = directory.slice(
          path.parse(directory).root.length - 1,
        );
        expect(driveLess.startsWith("\\")).toBe(true);
        expect(path.resolve(driveLess)).toBe(directory);
        expect(
          path.join(driveLess, descriptorName(workspaceId)).length,
        ).toBeLessThan(260);
        await refusedForLength(handle, { directory: driveLess, workspaceId });
        expect(readdirSync(directory)).toEqual([]);
        expect(acl(directory)).toBe(before);
      }, 30_000);

      it("still serves the longest directory whose descriptor fits under 260 characters", async () => {
        const { handle, workspaceId } = await service();
        const directory = sized(258 - descriptorName(workspaceId).length);
        const options = { directory, workspaceId };
        const channel = await startLocalOrchestrationControlChannel(
          handle,
          options,
        );
        try {
          expect(path.join(directory, descriptorName(workspaceId)).length).toBe(
            259,
          );
          expect(
            (await sendLocalOrchestrationControl(options, { action: "status" }))
              .ownerId,
          ).toBe(handle.status().ownerId);
        } finally {
          await channel.close();
        }
        expect(readdirSync(directory)).toEqual([]);
      }, 30_000);
    });
  },
);
