/**
 * Opt-in live tests for the Podman coordinator reference deployment.
 *
 * Requires a running rootless Podman (machine or Linux host) and the image:
 *   podman build -f deploy/podman/Containerfile \
 *     --ignorefile deploy/podman/Containerfile.containerignore \
 *     -t localhost/sandcastle-coordinator:dev .
 * Run with SANDCASTLE_PODMAN_TESTS=1. Creates and removes its own volumes and
 * containers (prefixed `sc-test-`); never touches other Podman objects.
 */

import { afterAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const enabled = process.env.SANDCASTLE_PODMAN_TESTS === "1";
const image =
  process.env.SANDCASTLE_PODMAN_IMAGE ?? "localhost/sandcastle-coordinator:dev";
const run = `sc-test-${randomUUID().slice(0, 8)}`;
const userns = "--userns=keep-id:uid=1000,gid=1000";
const created: { volumes: string[]; containers: string[]; dirs: string[] } = {
  volumes: [],
  containers: [],
  dirs: [],
};

const podman = (args: string[]) =>
  spawnSync("podman", args, { encoding: "utf8", timeout: 120_000 });
const volume = (suffix: string) => {
  const name = `${run}-${suffix}`;
  execFileSync("podman", ["volume", "create", name]);
  created.volumes.push(name);
  return name;
};
const cli = (mountArgs: string[], ...args: string[]) => {
  const result = podman([
    "run",
    "--rm",
    userns,
    "--hostname",
    "sandcastle-coordinator",
    "--tmpfs",
    "/tmp",
    ...mountArgs,
    image,
    "orchestrate",
    "workspace",
    ...args,
  ]);
  return `${result.stdout}\n${result.stderr}`;
};
const waitForLog = async (container: string, pattern: RegExp) => {
  for (let i = 0; i < 60; i++) {
    const logs = podman(["logs", container]);
    const text = `${logs.stdout}${logs.stderr}`;
    if (pattern.test(text)) return text;
    if (
      !/running/i.test(
        podman(["inspect", "-f", "{{.State.Status}}", container]).stdout,
      )
    )
      return text;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return "";
};

afterAll(() => {
  if (!enabled) return;
  for (const c of created.containers) podman(["rm", "-f", "-v", c]);
  for (const v of created.volumes) podman(["volume", "rm", "-f", v]);
  for (const d of created.dirs) fs.rmSync(d, { recursive: true, force: true });
}, 120_000);

describe.skipIf(!enabled)(
  "Podman coordinator reference deployment (live)",
  () => {
    const db = "/var/lib/sandcastle/workspace/workspace.db";

    it("accepts a named volume and rejects overlay and host-share state", () => {
      const state = volume("state");
      expect(
        cli(["-v", `${state}:/var/lib/sandcastle:U`], "list", "--database", db),
      ).toContain("workspace not initialized");
      expect(
        cli([], "list", "--database", "/home/node/state/workspace.db"),
      ).toContain("is on overlayfs");
      const share = fs.mkdtempSync(path.join(os.tmpdir(), `${run}-share-`));
      created.dirs.push(share);
      expect(
        cli(["-v", `${share}:/var/lib/sandcastle`], "list", "--database", db),
      ).toMatch(/is on (9p|fuse\/virtiofs)/);
    }, 120_000);

    it("restarts after a graceful stop with durable state and pinned hostname", async () => {
      const state = volume("graceful");
      const mounts = ["-v", `${state}:/var/lib/sandcastle:U`, "--read-only"];
      expect(cli(mounts, "init", "--database", db)).not.toMatch(/Error:/);
      for (const suffix of ["g1", "g2"]) {
        const name = `${run}-${suffix}`;
        created.containers.push(name);
        expect(
          podman([
            "run",
            "-d",
            "--name",
            name,
            userns,
            "--hostname",
            "sandcastle-coordinator",
            "--tmpfs",
            "/tmp",
            ...mounts,
            image,
          ]).status,
        ).toBe(0);
        expect(await waitForLog(name, /"event":"service-ready"/)).toMatch(
          /"event":"service-ready"/,
        );
        expect(podman(["stop", "-t", "30", name]).status).toBe(0);
        expect(
          podman(["inspect", "-f", "{{.State.ExitCode}}", name]).stdout.trim(),
        ).toBe("0");
      }
    }, 180_000);

    // #33 (PR #74): a settled coordinator's kernel-held owner lock is released
    // when the container dies, so a replacement with the same PID 1 and pinned
    // hostname can take over.
    it("recovers ownership after a SIGKILLed coordinator container", async () => {
      const state = volume("sigkill");
      const mounts = ["-v", `${state}:/var/lib/sandcastle:U`, "--read-only"];
      expect(cli(mounts, "init", "--database", db)).not.toMatch(/Error:/);
      const start = (suffix: string) => {
        const name = `${run}-${suffix}`;
        created.containers.push(name);
        expect(
          podman([
            "run",
            "-d",
            "--name",
            name,
            userns,
            "--hostname",
            "sandcastle-coordinator",
            "--tmpfs",
            "/tmp",
            ...mounts,
            image,
          ]).status,
        ).toBe(0);
        return name;
      };
      const first = start("k1");
      expect(await waitForLog(first, /"event":"service-ready"/)).toMatch(
        /"event":"service-ready"/,
      );
      expect(podman(["kill", "-s", "KILL", first]).status).toBe(0);
      expect(
        podman(["inspect", "-f", "{{.State.ExitCode}}", first]).stdout.trim(),
      ).toBe("137");
      const second = start("k2");
      const logs = await waitForLog(second, /"event":"service-ready"/);
      expect(logs).not.toMatch(/service-already-owned/);
      expect(logs).toMatch(/"event":"service-ready"/);
      expect(podman(["stop", "-t", "30", second]).status).toBe(0);
    }, 180_000);
  },
);
