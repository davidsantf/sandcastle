import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  assertPodmanDurableStorage,
  isPodmanDurableProfile,
  type DurableStorageProbe,
} from "./PodmanDurableStorage.js";
import { OrchestrationWorkspaceStore } from "./OrchestrationWorkspace.js";

const probe = (
  overrides: Partial<{ type: number; uid: number; mode: number }> & {
    platform?: NodeJS.Platform;
    processUid?: number | undefined;
  } = {},
): DurableStorageProbe => ({
  platform: overrides.platform ?? "linux",
  uid: "processUid" in overrides ? overrides.processUid : 1000,
  statfs: () => ({ type: overrides.type ?? 0xef53 }),
  stat: () => ({
    uid: overrides.uid ?? 1000,
    mode: overrides.mode ?? 0o40700,
  }),
});

describe("assertPodmanDurableStorage", () => {
  it("accepts an owner-only ext4/xfs/btrfs directory", () => {
    for (const type of [0xef53, 0x58465342, 0x9123683e])
      expect(() =>
        assertPodmanDurableStorage("/state", probe({ type })),
      ).not.toThrow();
  });

  it.each([
    [0x01021997, "9p"],
    [0x65735546, "virtiofs"],
    [0x6969, "nfs"],
    [0xff534d42, "cifs"],
    [0x794c7630, "overlayfs"],
    [0x01021994, "tmpfs"],
    [0x12345678, "unverified filesystem (type 0x12345678)"],
  ])("rejects filesystem 0x%s (%s)", (type, label) => {
    expect(() => assertPodmanDurableStorage("/state", probe({ type }))).toThrow(
      label,
    );
  });

  it("rejects foreign ownership and group/other-writable directories", () => {
    expect(() =>
      assertPodmanDurableStorage("/state", probe({ uid: 0 })),
    ).toThrow("owned by uid 0, not the coordinator uid 1000");
    expect(() =>
      assertPodmanDurableStorage("/state", probe({ mode: 0o40777 })),
    ).toThrow("writable by group or others (mode 777)");
  });

  it("explicitly rejects native Windows instead of falling back", () => {
    expect(() =>
      assertPodmanDurableStorage(
        "C:\\state",
        probe({ platform: "win32", processUid: undefined }),
      ),
    ).toThrow("not supported on native win32");
  });
});

describe("Podman durable profile wiring", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is off by default and rejects unknown profile names", () => {
    expect(isPodmanDurableProfile({})).toBe(false);
    expect(() =>
      isPodmanDurableProfile({ SANDCASTLE_DURABLE_PROFILE: "docker" }),
    ).toThrow("only supported durable container profile is 'podman'");
  });

  it.skipIf(process.platform === "linux")(
    "makes the workspace store reject the profile on native non-Linux hosts before opening the journal",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-profile-"));
      try {
        const database = path.join(dir, "workspace.db");
        vi.stubEnv("SANDCASTLE_DURABLE_PROFILE", "podman");
        expect(() => new OrchestrationWorkspaceStore(database)).toThrow(
          `not supported on native ${process.platform}`,
        );
        expect(fs.existsSync(database)).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
