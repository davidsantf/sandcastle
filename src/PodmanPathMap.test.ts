import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createPodmanHostPathMapper,
  parsePodmanHostPathMap,
} from "./PodmanPathMap.js";

const map = createPodmanHostPathMapper([
  { coordinatorPath: "/workspace", podmanHostPath: "/var/lib/vol/ws/_data" },
  {
    coordinatorPath: "/workspace/.git-shared",
    podmanHostPath: "/var/lib/vol/git/_data",
  },
  { coordinatorPath: "/tmp/sandcastle", podmanHostPath: "/var/lib/vol/tmp" },
]);

describe("createPodmanHostPathMapper", () => {
  it("maps repositories, worktrees, shared Git metadata and temp files by longest prefix", () => {
    expect(map("/workspace")).toBe("/var/lib/vol/ws/_data");
    expect(map("/workspace/repo/.sandcastle/worktrees/a")).toBe(
      "/var/lib/vol/ws/_data/repo/.sandcastle/worktrees/a",
    );
    expect(map("/workspace/.git-shared/worktrees/a")).toBe(
      "/var/lib/vol/git/_data/worktrees/a",
    );
    expect(map("/tmp/sandcastle/sandcastle-git-1/git-override")).toBe(
      "/var/lib/vol/tmp/sandcastle-git-1/git-override",
    );
  });

  it("rejects unmapped, sibling-prefix and traversal paths", () => {
    for (const p of [
      "/home/agent/repo",
      "/workspace-other/repo",
      "/workspace/../etc/passwd",
      "/tmp/other",
    ])
      expect(() => map(p)).toThrow("is not mapped to the Podman host");
    expect(() => map("relative/path")).toThrow("non-absolute");
  });

  it.skipIf(process.platform === "win32")(
    "maps symlink aliases to their real location",
    () => {
      const dir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "path-map-")),
      );
      try {
        fs.mkdirSync(path.join(dir, "real"));
        fs.symlinkSync(path.join(dir, "real"), path.join(dir, "alias"));
        const aliasMap = createPodmanHostPathMapper([
          {
            coordinatorPath: path.join(dir, "real"),
            podmanHostPath: "/host/real",
          },
        ]);
        expect(aliasMap(path.join(dir, "alias"))).toBe("/host/real");
        expect(aliasMap(path.join(dir, "alias", "not-yet", "file"))).toBe(
          "/host/real/not-yet/file",
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("parsePodmanHostPathMap", () => {
  it("parses JSON and rejects invalid entries", () => {
    expect(
      parsePodmanHostPathMap(
        '[{"coordinatorPath":"/a/","podmanHostPath":"/b"}]',
      ),
    ).toEqual([{ coordinatorPath: "/a", podmanHostPath: "/b" }]);
    expect(() => parsePodmanHostPathMap("[]")).toThrow("non-empty");
    expect(() =>
      parsePodmanHostPathMap([{ coordinatorPath: "a", podmanHostPath: "/b" }]),
    ).toThrow("coordinatorPath must be an absolute POSIX path");
    expect(() =>
      parsePodmanHostPathMap([
        { coordinatorPath: "/a/../b", podmanHostPath: "/b" },
      ]),
    ).toThrow("must be normalized");
    expect(() =>
      parsePodmanHostPathMap([
        { coordinatorPath: "/a", podmanHostPath: "/b" },
        { coordinatorPath: "/a", podmanHostPath: "/c" },
      ]),
    ).toThrow("Duplicate");
  });
});
