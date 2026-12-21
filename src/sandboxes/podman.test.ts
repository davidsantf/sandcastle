import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async () => {
  const actual =
    await vi.importActual<typeof import("node:child_process")>(
      "node:child_process",
    );

  return {
    ...actual,
    execFile: vi.fn(),
    execFileSync: vi.fn(),
    spawn: vi.fn(),
  };
});

import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  mkdtempSync,
  unlinkSync,
  rmdirSync,
} from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  podman,
  defaultImageName,
  podmanWorkerInstanceId,
  podmanWorkerCleanupFromEnv,
  podmanWorkspaceWorkerScope,
  removeStalePodmanWorkers,
  startPodmanWorkerCleanup,
} from "./podman.js";
import type { BindMountSandboxHandle } from "../SandboxProvider.js";

const mockExecFile = vi.mocked(execFile);
const mockExecFileSync = vi.mocked(execFileSync);

// T4: only machine-list emits JSON; all other successful Podman calls are empty.
const podmanStdout = (args: unknown): string =>
  Array.isArray(args) && args.join(" ") === "machine list --format json"
    ? JSON.stringify([{ Name: "test-machine", Running: true }])
    : "";

const mockPodmanSuccess = () => {
  mockExecFile.mockImplementation((_command, args, ...rest: any[]) => {
    const callback = rest[rest.length - 1];
    callback(null, podmanStdout(args), "");
    return undefined as any;
  });
};

afterEach(() => {
  mockExecFile.mockReset();
});

describe("podman()", () => {
  it("returns a SandboxProvider with tag 'bind-mount' and name 'podman'", () => {
    const provider = podman();
    expect(provider.tag).toBe("bind-mount");
    expect(provider.name).toBe("podman");
  });

  it("accepts an imageName option", () => {
    const provider = podman({ imageName: "my-image:latest" });
    expect(provider.tag).toBe("bind-mount");
    expect(provider.name).toBe("podman");
  });

  it("has a create function", () => {
    const provider = podman();
    expect(typeof provider.create).toBe("function");
  });

  it("accepts selinuxLabel option", () => {
    // Just verify construction succeeds with each option
    const withZ = podman({ selinuxLabel: "z" });
    const withBigZ = podman({ selinuxLabel: "Z" });
    const withFalse = podman({ selinuxLabel: false });
    expect(withZ.tag).toBe("bind-mount");
    expect(withBigZ.tag).toBe("bind-mount");
    expect(withFalse.tag).toBe("bind-mount");
  });

  it("accepts a mounts option with valid paths", () => {
    const provider = podman({
      mounts: [{ hostPath: "~", sandboxPath: "/mnt/home" }],
    });
    expect(provider.tag).toBe("bind-mount");
  });

  it("throws at construction time if a mount hostPath does not exist", () => {
    expect(() =>
      podman({
        mounts: [
          {
            hostPath: "/nonexistent/path/does/not/exist",
            sandboxPath: "/mnt/cache",
          },
        ],
      }),
    ).toThrow("Mount hostPath does not exist");
  });

  it("resolves relative hostPath against process.cwd()", () => {
    const provider = podman({
      mounts: [{ hostPath: "src", sandboxPath: "/mnt/src" }],
    });
    expect(provider.tag).toBe("bind-mount");
  });

  it("resolves dot-prefixed relative hostPath against process.cwd()", () => {
    const provider = podman({
      mounts: [{ hostPath: "./src", sandboxPath: "/mnt/src" }],
    });
    expect(provider.tag).toBe("bind-mount");
  });

  it("throws for relative hostPath that does not exist", () => {
    expect(() =>
      podman({
        mounts: [{ hostPath: "nonexistent_dir_xyz", sandboxPath: "/mnt/data" }],
      }),
    ).toThrow("Mount hostPath does not exist");
  });

  it("resolves relative sandboxPath against sandbox repo dir", async () => {
    mockPodmanSuccess();

    const provider = podman({
      selinuxLabel: false,
      mounts: [{ hostPath: "src", sandboxPath: "data" }],
    });

    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    // sandboxPath "data" should resolve to /home/agent/workspace/data
    const srcMount = runArgs?.find((arg: string) =>
      arg.includes("/home/agent/workspace/data"),
    );
    expect(srcMount).toBeDefined();

    await handle.close();
  });

  it("accepts an env option", () => {
    const provider = podman({ env: { MY_VAR: "hello" } });
    expect(provider.tag).toBe("bind-mount");
    expect(provider.env).toEqual({ MY_VAR: "hello" });
  });

  it("defaults env to empty object when not provided", () => {
    const provider = podman();
    expect(provider.env).toEqual({});
  });

  it("formats readonly SELinux mounts as :ro,z", async () => {
    mockPodmanSuccess();

    const provider = podman({
      selinuxLabel: "z",
      mounts: [{ hostPath: "~", sandboxPath: "/mnt/home", readonly: true }],
    });

    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1];

    expect(runArgs).toContain(`${homedir()}:/mnt/home:ro,z`);

    await handle.close();
  });

  it("formats writable SELinux mounts as :z", async () => {
    mockPodmanSuccess();

    const provider = podman({
      selinuxLabel: "z",
      mounts: [{ hostPath: "~", sandboxPath: "/mnt/home" }],
    });

    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1];

    expect(runArgs).toContain(`${homedir()}:/mnt/home:z`);

    await handle.close();
  });

  it("formats readonly mounts without SELinux as :ro", async () => {
    mockPodmanSuccess();

    const provider = podman({
      selinuxLabel: false,
      mounts: [{ hostPath: "~", sandboxPath: "/mnt/home", readonly: true }],
    });

    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1];

    expect(runArgs).toContain(`${homedir()}:/mnt/home:ro`);

    await handle.close();
  });

  it("formats mounts with no options when writable and no SELinux", async () => {
    mockPodmanSuccess();

    const provider = podman({
      selinuxLabel: false,
      mounts: [{ hostPath: "~", sandboxPath: "/mnt/home" }],
    });

    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1];

    expect(runArgs).toContain(`${homedir()}:/mnt/home`);
    // Should NOT have any trailing options
    expect(runArgs).not.toContain(`${homedir()}:/mnt/home:`);

    await handle.close();
  });

  it("passes --userns=keep-id by default", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    expect(runArgs).toContain("--userns=keep-id:uid=1000,gid=1000");

    await handle.close();
  });

  it("passes custom containerUid/containerGid to --userns and --user", async () => {
    mockPodmanSuccess();

    const provider = podman({ containerUid: 500, containerGid: 500 });
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    expect(runArgs).toContain("--userns=keep-id:uid=500,gid=500");
    const userIdx = runArgs.indexOf("--user");
    expect(runArgs[userIdx + 1]).toBe("500:500");

    await handle.close();
  });

  it("allows disabling userns via option", async () => {
    mockPodmanSuccess();

    const provider = podman({ userns: false });
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    expect(runArgs).not.toContain("--userns=keep-id:uid=1000,gid=1000");

    await handle.close();
  });

  it("throws a clear error when image is not found locally", async () => {
    // Fail image inspection, not the platform-dependent machine preflight.
    mockExecFile.mockImplementation((_command, args, ...rest: any[]) => {
      const callback = rest[rest.length - 1];
      if (Array.isArray(args) && args[0] === "image" && args[1] === "inspect") {
        callback(new Error("no such image"), "", "");
      } else {
        callback(null, podmanStdout(args), "");
      }
      return undefined as any;
    });

    const provider = podman({ imageName: "my-app:latest" });

    await expect(
      provider.create({
        worktreePath: "/tmp/worktree",
        hostRepoPath: "/tmp/repo",
        mounts: [
          { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
        ],
        env: {},
      }),
    ).rejects.toThrow(
      "Image 'my-app:latest' not found locally. Build it first with 'podman build -t my-app:latest .'",
    );
  });

  it.each(
    ["darwin", "win32"].flatMap((platform) =>
      ["[]", '[{"Running":false}]', "invalid JSON", null].map((stdout) => ({
        platform,
        stdout,
      })),
    ),
  )(
    "rejects unavailable Podman Machine on $platform (stdout: $stdout)",
    async ({ platform, stdout }) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: platform });

      try {
        // podman machine list returns no running machines
        mockExecFile.mockImplementation((_command, args, ...rest: any[]) => {
          const callback = rest[rest.length - 1];
          if (
            Array.isArray(args) &&
            args.join(" ") === "machine list --format json"
          ) {
            callback(
              stdout === null ? new Error("machine list failed") : null,
              stdout ?? "",
              "",
            );
          } else {
            callback(null, "", "");
          }
          return undefined as any;
        });

        const provider = podman();

        await expect(
          provider.create({
            worktreePath: "/tmp/worktree",
            hostRepoPath: "/tmp/repo",
            mounts: [
              {
                hostPath: "/tmp/worktree",
                sandboxPath: "/home/agent/workspace",
              },
            ],
            env: {},
          }),
        ).rejects.toThrow("Podman Machine is not running");
        expect(mockExecFile.mock.calls.map(([, args]) => args)).toEqual([
          ["machine", "list", "--format", "json"],
        ]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    },
  );

  it("accepts a network option as a string", () => {
    const provider = podman({ network: "my-network" });
    expect(provider.tag).toBe("bind-mount");
  });

  it("accepts a network option as an array", () => {
    const provider = podman({ network: ["net1", "net2"] });
    expect(provider.tag).toBe("bind-mount");
  });

  it("passes --network flag when network is a string", async () => {
    mockPodmanSuccess();

    const provider = podman({ network: "my-network" });
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    const networkIdx = runArgs.indexOf("--network");
    expect(networkIdx).toBeGreaterThan(-1);
    expect(runArgs[networkIdx + 1]).toBe("my-network");

    await handle.close();
  });

  it("passes multiple --network flags when network is an array", async () => {
    mockPodmanSuccess();

    const provider = podman({ network: ["net1", "net2"] });
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    const firstIdx = runArgs.indexOf("--network");
    expect(firstIdx).toBeGreaterThan(-1);
    expect(runArgs[firstIdx + 1]).toBe("net1");
    const secondIdx = runArgs.indexOf("--network", firstIdx + 1);
    expect(secondIdx).toBeGreaterThan(-1);
    expect(runArgs[secondIdx + 1]).toBe("net2");

    await handle.close();
  });

  it("passes --group-add flags to podman run, stringifying numeric GIDs", async () => {
    mockPodmanSuccess();

    const provider = podman({ groups: ["docker", 999] });
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    const firstIdx = runArgs.indexOf("--group-add");
    expect(firstIdx).toBeGreaterThan(-1);
    expect(runArgs[firstIdx + 1]).toBe("docker");
    const secondIdx = runArgs.indexOf("--group-add", firstIdx + 1);
    expect(secondIdx).toBeGreaterThan(-1);
    expect(runArgs[secondIdx + 1]).toBe("999");

    await handle.close();
  });

  it("does not pass --group-add flag when groups is omitted", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    expect(runArgs).not.toContain("--group-add");

    await handle.close();
  });

  it("passes --device flags to podman run in order", async () => {
    mockPodmanSuccess();

    const provider = podman({ devices: ["/dev/kvm", "/dev/fuse"] });
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    const firstIdx = runArgs.indexOf("--device");
    expect(firstIdx).toBeGreaterThan(-1);
    expect(runArgs[firstIdx + 1]).toBe("/dev/kvm");
    const secondIdx = runArgs.indexOf("--device", firstIdx + 1);
    expect(secondIdx).toBeGreaterThan(-1);
    expect(runArgs[secondIdx + 1]).toBe("/dev/fuse");

    await handle.close();
  });

  it("does not pass --device flag when devices is omitted", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    expect(runArgs).not.toContain("--device");

    await handle.close();
  });

  it("passes --cpus flag to podman run when cpus is provided", async () => {
    mockPodmanSuccess();

    const provider = podman({ cpus: 1.5 });
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    const idx = runArgs.indexOf("--cpus");
    expect(idx).toBeGreaterThan(-1);
    expect(runArgs[idx + 1]).toBe("1.5");

    await handle.close();
  });

  it("does not pass --cpus flag when cpus is omitted", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    expect(runArgs).not.toContain("--cpus");

    await handle.close();
  });

  it("does not pass --network flag when network is omitted", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const runArgs = mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

    expect(runArgs).not.toContain("--network");

    await handle.close();
  });

  it("does not run chown after container start", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    // Verify no chown exec call was made
    const chownCall = mockExecFile.mock.calls.find(
      ([cmd, args]) =>
        cmd === "podman" && Array.isArray(args) && args.includes("chown"),
    );
    expect(chownCall).toBeUndefined();

    await handle.close();
  });

  it("copyFileIn calls podman cp with correct arguments", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const bmHandle = handle as BindMountSandboxHandle;
    await bmHandle.copyFileIn("/host/file.txt", "/sandbox/file.txt");

    const cpCall = mockExecFile.mock.calls.find(
      ([cmd, args]) =>
        cmd === "podman" &&
        Array.isArray(args) &&
        args[0] === "cp" &&
        args[1] === "/host/file.txt",
    );
    expect(cpCall).toBeDefined();
    const cpArgs = cpCall![1] as string[];
    expect(cpArgs[0]).toBe("cp");
    expect(cpArgs[1]).toBe("/host/file.txt");
    expect(cpArgs[2]).toMatch(/^sandcastle-.*:\/sandbox\/file\.txt$/);

    await handle.close();
  });

  it("copyFileOut calls podman cp with correct arguments", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const bmHandle = handle as BindMountSandboxHandle;
    await bmHandle.copyFileOut("/sandbox/output.txt", "/host/output.txt");

    const cpCall = mockExecFile.mock.calls.find(
      ([cmd, args]) =>
        cmd === "podman" &&
        Array.isArray(args) &&
        args[0] === "cp" &&
        args[2] === "/host/output.txt",
    );
    expect(cpCall).toBeDefined();
    const cpArgs = cpCall![1] as string[];
    expect(cpArgs[0]).toBe("cp");
    expect(cpArgs[1]).toMatch(/^sandcastle-.*:\/sandbox\/output\.txt$/);
    expect(cpArgs[2]).toBe("/host/output.txt");

    await handle.close();
  });

  it("copyFileIn rejects when podman cp fails", async () => {
    mockExecFile.mockImplementation((_command, args, ...rest: any[]) => {
      const callback = rest[rest.length - 1];
      if (Array.isArray(args) && args[0] === "cp") {
        callback(new Error("no such file"));
      } else {
        callback(null, podmanStdout(args), "");
      }
      return undefined as any;
    });

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    const bmHandle = handle as BindMountSandboxHandle;
    await expect(
      bmHandle.copyFileIn("/nonexistent", "/sandbox/file.txt"),
    ).rejects.toThrow("podman cp (in) failed");

    await handle.close();
  });

  it("runs mkdir+chown for file mount parent dirs after container start", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "podman-test-"));
    const tmpFile = join(tmpDir, "auth.json");
    writeFileSync(tmpFile, "{}");

    mockPodmanSuccess();

    const provider = podman({
      mounts: [
        { hostPath: tmpFile, sandboxPath: "/home/agent/.codex/auth.json" },
      ],
    });
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    // Find the podman exec call for mkdir+chown
    const mkdirCall = mockExecFile.mock.calls.find(
      ([cmd, args]) =>
        cmd === "podman" &&
        Array.isArray(args) &&
        args[0] === "exec" &&
        args.some(
          (a: string) =>
            typeof a === "string" && a.includes("mkdir") && a.includes("chown"),
        ),
    );
    expect(mkdirCall).toBeDefined();
    const mkdirArgs = mkdirCall![1] as string[];
    // Should run as root
    expect(mkdirArgs).toContain("--user");
    expect(mkdirArgs[mkdirArgs.indexOf("--user") + 1]).toBe("0:0");
    // Script body is fixed; the dir and uid:gid are passed as argv after `sh`
    const shCmdIdx = mkdirArgs.indexOf("-c");
    const shCmd = mkdirArgs[shCmdIdx + 1]!;
    expect(shCmd).toContain("mkdir -p");
    expect(shCmd).toContain("chown");
    expect(mkdirArgs).toContain("/home/agent/.codex");
    expect(mkdirArgs).toContain("1000:1000");

    unlinkSync(tmpFile);
    rmdirSync(tmpDir);
    await handle.close();
  });

  it("does not run mkdir+chown when there are no file mounts", async () => {
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    // Should NOT have any podman exec for mkdir
    const mkdirCall = mockExecFile.mock.calls.find(
      ([cmd, args]) =>
        cmd === "podman" &&
        Array.isArray(args) &&
        args[0] === "exec" &&
        args.some((a: string) => typeof a === "string" && a.includes("mkdir")),
    );
    expect(mkdirCall).toBeUndefined();

    await handle.close();
  });

  it("throws at construction time for file mount with parent outside /home/agent", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "podman-test-"));
    const tmpFile = join(tmpDir, "config.json");
    writeFileSync(tmpFile, "{}");

    expect(() =>
      podman({
        mounts: [{ hostPath: tmpFile, sandboxPath: "/opt/foo/config.json" }],
      }),
    ).toThrow(/outside the sandbox home directory/);

    unlinkSync(tmpFile);
    rmdirSync(tmpDir);
  });

  it("includes timeout on signal handler cleanup", async () => {
    // Allow image inspect + podman run to succeed
    mockPodmanSuccess();

    const provider = podman();
    const handle = await provider.create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [
        { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
      ],
      env: {},
    });

    // Trigger a registered exit handler
    const exitListeners = process.listeners("exit");
    const sandcastleListener = exitListeners[exitListeners.length - 1];
    sandcastleListener!(0);

    // Check that execFileSync was called with timeout option
    const rmCall = mockExecFileSync.mock.calls.find(
      ([cmd, args]) =>
        cmd === "podman" && Array.isArray(args) && args[0] === "rm",
    );
    expect(rmCall).toBeDefined();
    expect(rmCall![2]).toMatchObject({ timeout: 5000 });

    await handle.close();
  });

  it("shares a single SIGINT listener across many concurrent sandboxes", async () => {
    mockPodmanSuccess();

    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");
    const exitBefore = process.listenerCount("exit");

    const provider = podman();
    const handles: BindMountSandboxHandle[] = [];
    for (let i = 0; i < 12; i++) {
      handles.push(
        (await provider.create({
          worktreePath: "/tmp/worktree",
          hostRepoPath: "/tmp/repo",
          mounts: [
            { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
          ],
          env: {},
        })) as BindMountSandboxHandle,
      );
    }

    // 12 sandboxes must not add 12 listeners (which would trip Node's warning).
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore + 1);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore + 1);
    expect(process.listenerCount("exit")).toBe(exitBefore + 1);

    for (const h of handles) await h.close();

    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
    expect(process.listenerCount("exit")).toBe(exitBefore);
  });
});

describe("podman() secret and control-socket hardening", () => {
  const worktreeMount = {
    hostPath: "/tmp/worktree",
    sandboxPath: "/home/agent/workspace",
  };

  it("keeps env values out of argv and passes them via a removed owner-only env file", async () => {
    const secret = "s3cr3t-token-value";
    const multiline = "line-one\nline-two-secret";
    let envFilePath: string | undefined;
    let envFileContent: string | undefined;
    let envFileMode: number | undefined;
    let runOptions: { env?: NodeJS.ProcessEnv } | undefined;
    mockExecFile.mockImplementation((_command, args, ...rest: any[]) => {
      const callback = rest[rest.length - 1];
      if (Array.isArray(args) && args[0] === "run") {
        envFilePath = args[args.indexOf("--env-file") + 1];
        envFileContent = readFileSync(envFilePath!, "utf8");
        envFileMode = statSync(envFilePath!).mode & 0o777;
        runOptions = rest[0];
      }
      callback(null, podmanStdout(args), "");
      return undefined as any;
    });

    const handle = await podman().create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [worktreeMount],
      env: { API_TOKEN: secret, PEM: multiline },
    });

    const allArgs = mockExecFile.mock.calls.flatMap(([, args]) =>
      Array.isArray(args) ? (args as string[]) : [],
    );
    for (const arg of allArgs) {
      expect(arg).not.toContain(secret);
      expect(arg).not.toContain("line-two-secret");
    }
    expect(allArgs).not.toContain("-e");
    expect(envFileContent).toBe(`API_TOKEN=${secret}\nPEM\nHOME=/home/agent\n`);
    expect(runOptions?.env?.PEM).toBe(multiline);
    expect(runOptions?.env?.API_TOKEN).toBeUndefined();
    if (process.platform !== "win32") expect(envFileMode).toBe(0o600);
    expect(existsSync(envFilePath!)).toBe(false);

    await handle.close();
  });

  it("removes the env file when podman run fails", async () => {
    let envFilePath: string | undefined;
    mockExecFile.mockImplementation((_command, args, ...rest: any[]) => {
      const callback = rest[rest.length - 1];
      if (Array.isArray(args) && args[0] === "run") {
        envFilePath = args[args.indexOf("--env-file") + 1];
        callback(new Error("boom"), "", "");
      } else {
        callback(null, podmanStdout(args), "");
      }
      return undefined as any;
    });

    await expect(
      podman().create({
        worktreePath: "/tmp/worktree",
        hostRepoPath: "/tmp/repo",
        mounts: [worktreeMount],
        env: { API_TOKEN: "x" },
      }),
    ).rejects.toThrow("podman run failed");
    expect(envFilePath).toMatch(/sandcastle-podman-env-/);
    expect(existsSync(envFilePath!)).toBe(false);
  });

  it("rejects env names Podman would misparse without echoing values", async () => {
    mockPodmanSuccess();
    const create = podman().create({
      worktreePath: "/tmp/worktree",
      hostRepoPath: "/tmp/repo",
      mounts: [worktreeMount],
      env: { "BAD=NAME": "hidden-value" },
    });
    await expect(create).rejects.toThrow(
      'Invalid environment variable name for Podman: "BAD=NAME"',
    );
    await expect(create).rejects.not.toThrow("hidden-value");
    expect(
      mockExecFile.mock.calls.some(
        ([, args]) => (args as string[])[0] === "run",
      ),
    ).toBe(false);
  });

  describe("control socket mounts", () => {
    let dir: string;
    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    });
    const setup = () => {
      dir = mkdtempSync(join(tmpdir(), "podman-sock-test-"));
      const engineDir = join(dir, "engine");
      mkdirSync(engineDir);
      writeFileSync(join(engineDir, "podman.sock"), "");
      writeFileSync(join(engineDir, "custom-endpoint"), "");
      return engineDir;
    };

    it("rejects a user mount of a podman/docker socket path", () => {
      const engineDir = setup();
      expect(() =>
        podman({
          mounts: [
            {
              hostPath: join(engineDir, "podman.sock"),
              sandboxPath: "/var/run/docker.sock",
            },
          ],
        }),
      ).toThrow("Refusing to mount a container engine control socket");
    });

    it("rejects a symlinked directory that resolves to one containing the DOCKER_HOST socket", () => {
      const engineDir = setup();
      vi.stubEnv("DOCKER_HOST", `unix://${join(engineDir, "custom-endpoint")}`);
      const alias = join(dir, "innocent");
      symlinkSync(engineDir, alias, "junction");
      expect(() =>
        podman({ mounts: [{ hostPath: alias, sandboxPath: "/mnt/x" }] }),
      ).toThrow(/control socket.*resolves to/);
    });

    it("rejects internal mounts at create time before running podman", async () => {
      const engineDir = setup();
      mockPodmanSuccess();
      await expect(
        podman().create({
          worktreePath: "/tmp/worktree",
          hostRepoPath: "/tmp/repo",
          mounts: [
            worktreeMount,
            {
              hostPath: join(engineDir, "podman.sock"),
              sandboxPath: "/run/podman/podman.sock",
            },
          ],
          env: {},
        }),
      ).rejects.toThrow("Refusing to mount a container engine control socket");
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it("still accepts unrelated directory mounts", () => {
      setup();
      const data = join(dir, "data");
      mkdirSync(data);
      expect(
        podman({ mounts: [{ hostPath: data, sandboxPath: "/mnt/data" }] }).tag,
      ).toBe("bind-mount");
    });
  });
});

describe("podman() hostPathMap", () => {
  afterEach(() => vi.unstubAllEnvs());
  const createOptions = {
    worktreePath: "/workspace/repo/.sandcastle/worktrees/w1",
    hostRepoPath: "/workspace/repo",
    mounts: [
      {
        hostPath: "/workspace/repo/.sandcastle/worktrees/w1",
        sandboxPath: "/home/agent/workspace",
      },
      {
        hostPath: "/workspace/repo/.git",
        sandboxPath: "/.sandcastle-parent-git",
      },
    ],
    env: {},
  };
  const runArgs = () =>
    mockExecFile.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    )?.[1] as string[];

  it("translates every mount source to the Podman host", async () => {
    mockPodmanSuccess();
    const handle = await podman({
      selinuxLabel: false,
      hostPathMap: [
        { coordinatorPath: "/workspace", podmanHostPath: "/srv/ws" },
      ],
    }).create(createOptions);
    expect(runArgs()).toContain(
      "/srv/ws/repo/.sandcastle/worktrees/w1:/home/agent/workspace",
    );
    expect(runArgs()).toContain("/srv/ws/repo/.git:/.sandcastle-parent-git");
    expect(runArgs()).toContain("-w");
    expect(runArgs()[runArgs().indexOf("-w") + 1]).toBe(
      "/home/agent/workspace",
    );
    await handle.close();
  });

  it("reads the map from SANDCASTLE_PODMAN_HOST_PATH_MAP and rejects unmapped mounts before calling podman", async () => {
    mockPodmanSuccess();
    vi.stubEnv(
      "SANDCASTLE_PODMAN_HOST_PATH_MAP",
      JSON.stringify([
        {
          coordinatorPath: "/workspace/repo/.sandcastle",
          podmanHostPath: "/srv/wt",
        },
      ]),
    );
    await expect(podman().create(createOptions)).rejects.toThrow(
      "Path /workspace/repo/.git is not mapped to the Podman host",
    );
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("rejects a mapping that lands on an engine socket", async () => {
    mockPodmanSuccess();
    await expect(
      podman({
        hostPathMap: [
          { coordinatorPath: "/workspace", podmanHostPath: "/srv/ws" },
          {
            coordinatorPath: "/workspace/repo/.sandcastle/worktrees/w1",
            podmanHostPath: "/run/user/1000",
          },
        ],
      }).create(createOptions),
    ).rejects.toThrow("Refusing to mount a container engine control socket");
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("names the env var when SANDCASTLE_PODMAN_HOST_PATH_MAP is malformed", () => {
    vi.stubEnv("SANDCASTLE_PODMAN_HOST_PATH_MAP", "{not json");
    expect(() => podman()).toThrow("Invalid SANDCASTLE_PODMAN_HOST_PATH_MAP");
  });

  it("rejects a mapping that lands on a named engine socket", async () => {
    mockPodmanSuccess();
    await expect(
      podman({
        hostPathMap: [
          { coordinatorPath: "/workspace", podmanHostPath: "/srv/ws" },
          {
            coordinatorPath: "/workspace/repo/.git",
            podmanHostPath: "/run/podman/podman.sock",
          },
        ],
      }).create(createOptions),
    ).rejects.toThrow("Refusing to mount a container engine control socket");
  });
});

describe("podman() worker labels and stale cleanup", () => {
  const createOptions = {
    worktreePath: "/tmp/worktree",
    hostRepoPath: "/tmp/repo",
    mounts: [
      { hostPath: "/tmp/worktree", sandboxPath: "/home/agent/workspace" },
    ],
    env: {},
  };

  it("labels workers as managed by this process instance plus caller scope", async () => {
    mockPodmanSuccess();
    const handle = await podman({
      labels: { "dev.example/workspace": "ws1" },
    }).create(createOptions);
    const args = mockExecFile.mock.calls.find(
      ([, a]) => Array.isArray(a) && a[0] === "run",
    )?.[1] as string[];
    expect(args).toEqual(
      expect.arrayContaining([
        "--label",
        "dev.example/workspace=ws1",
        "io.sandcastle.managed=true",
        `io.sandcastle.instance=${podmanWorkerInstanceId()}`,
      ]),
    );
    await handle.close();
  });

  it("rejects reserved or malformed label keys", () => {
    expect(() =>
      podman({ labels: { "io.sandcastle.instance": "spoof" } }),
    ).toThrow("reserved");
    expect(() => podman({ labels: { "bad key": "x" } })).toThrow(
      "Invalid Podman worker label key",
    );
  });

  it("removes only scoped managed workers from other instances", async () => {
    const listed = [
      {
        Id: "stale",
        Names: ["sandcastle-stale"],
        Labels: {
          "io.sandcastle.managed": "true",
          "io.sandcastle.instance": "previous",
          ws: "1",
        },
      },
      {
        Id: "mine",
        Names: ["sandcastle-mine"],
        Labels: {
          "io.sandcastle.managed": "true",
          "io.sandcastle.instance": podmanWorkerInstanceId(),
          ws: "1",
        },
      },
      {
        Id: "unmanaged",
        Labels: { "io.sandcastle.instance": "previous", ws: "1" },
      },
      {
        Id: "other-scope",
        Labels: {
          "io.sandcastle.managed": "true",
          "io.sandcastle.instance": "previous",
          ws: "2",
        },
      },
    ];
    mockExecFile.mockImplementation((_c, args, ...rest: any[]) => {
      const callback = rest[rest.length - 1];
      callback(
        null,
        (args as string[])[0] === "ps" ? JSON.stringify(listed) : "",
        "",
      );
      return undefined as any;
    });
    await expect(
      removeStalePodmanWorkers({ scope: { ws: "1" } }),
    ).resolves.toEqual(["sandcastle-stale"]);
    const [ps, rm] = mockExecFile.mock.calls.map(([, a]) => a as string[]);
    expect(ps).toEqual([
      "ps",
      "-a",
      "--filter",
      "label=ws=1",
      "--filter",
      "label=io.sandcastle.managed=true",
      "--format",
      "json",
    ]);
    expect(rm).toEqual(["rm", "-f", "-v", "stale"]);
  });

  it("refuses an empty scope and skips rm when nothing is stale", async () => {
    await expect(removeStalePodmanWorkers({ scope: {} })).rejects.toThrow(
      "non-empty scope",
    );
    mockExecFile.mockImplementation((_c, _a, ...rest: any[]) => {
      rest[rest.length - 1](null, "[]", "");
      return undefined as any;
    });
    await expect(
      removeStalePodmanWorkers({ scope: { ws: "1" } }),
    ).resolves.toEqual([]);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it("does not run podman rm once the signal is aborted and passes the signal to podman", async () => {
    const controller = new AbortController();
    mockExecFile.mockImplementation((_c, _a, ...rest: any[]) => {
      controller.abort();
      rest[rest.length - 1](
        null,
        JSON.stringify([
          {
            Id: "stale",
            Labels: {
              "io.sandcastle.managed": "true",
              "io.sandcastle.instance": "dead",
              ws: "1",
            },
          },
        ]),
        "",
      );
      return undefined as any;
    });
    await expect(
      removeStalePodmanWorkers({
        scope: { ws: "1" },
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0]![2]).toMatchObject({
      signal: controller.signal,
      timeout: 120_000,
    });
  });
});

describe("scheduled stale-worker cleanup", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs at start and on each interval, skips while not owner, survives failures and stops cleanly", async () => {
    vi.useFakeTimers();
    let owner = true;
    const removed: string[][] = [];
    const errors: unknown[] = [];
    const remove = vi
      .fn()
      .mockResolvedValueOnce(["orphan-1"])
      .mockRejectedValueOnce(new Error("podman unavailable"))
      .mockResolvedValue([]);
    const handle = startPodmanWorkerCleanup({
      scope: podmanWorkspaceWorkerScope("ws-a", "journal-1"),
      intervalMs: 1_000,
      isOwner: () => owner,
      onRemoved: (names) => removed.push(names),
      onError: (error) => errors.push(error),
      remove,
    });
    await handle.firstRun;
    expect(remove).toHaveBeenCalledWith({
      scope: {
        "sandcastle.workspace": "ws-a",
        "sandcastle.journal": "journal-1",
      },
      signal: expect.any(AbortSignal),
    });
    expect(removed).toEqual([["orphan-1"]]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(errors).toHaveLength(1);

    owner = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(remove).toHaveBeenCalledTimes(2);

    owner = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(remove).toHaveBeenCalledTimes(3);

    await handle.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(remove).toHaveBeenCalledTimes(3);
  });

  it("never overlaps runs and aborts an in-flight run on stop without reporting it", async () => {
    vi.useFakeTimers();
    let active = 0;
    let maxActive = 0;
    let signal: AbortSignal | undefined;
    const errors: unknown[] = [];
    const remove = vi.fn(
      async (options: { signal?: AbortSignal }): Promise<string[]> => {
        active++;
        maxActive = Math.max(maxActive, active);
        signal = options.signal;
        try {
          await new Promise<void>((_, reject) =>
            options.signal?.addEventListener("abort", () =>
              reject(new Error("killed")),
            ),
          );
          return [];
        } finally {
          active--;
        }
      },
    );
    const handle = startPodmanWorkerCleanup({
      scope: { ws: "1" },
      intervalMs: 10,
      onError: (error) => errors.push(error),
      remove,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);
    await handle.stop();
    expect(signal?.aborted).toBe(true);
    expect(active).toBe(0);
    expect(maxActive).toBe(1);
    expect(errors).toEqual([]);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("rejects an empty scope, reserved keys and invalid intervals", () => {
    expect(() =>
      startPodmanWorkerCleanup({ scope: {}, intervalMs: 1_000 }),
    ).toThrow("non-empty scope");
    expect(() =>
      startPodmanWorkerCleanup({
        scope: { "io.sandcastle.instance": "x" },
        intervalMs: 1_000,
      }),
    ).toThrow("reserved");
    expect(() =>
      startPodmanWorkerCleanup({ scope: { ws: "1" }, intervalMs: 0 }),
    ).toThrow("positive integer");
  });

  it("reads opt-in settings from the environment and fails closed on bad values", () => {
    expect(podmanWorkerCleanupFromEnv({})).toBeUndefined();
    expect(
      podmanWorkerCleanupFromEnv({ SANDCASTLE_PODMAN_WORKER_CLEANUP: "0" }),
    ).toBeUndefined();
    expect(
      podmanWorkerCleanupFromEnv({ SANDCASTLE_PODMAN_WORKER_CLEANUP: "1" }),
    ).toEqual({ intervalMs: 300_000 });
    expect(
      podmanWorkerCleanupFromEnv({
        SANDCASTLE_PODMAN_WORKER_CLEANUP: "1",
        SANDCASTLE_PODMAN_WORKER_CLEANUP_INTERVAL_MS: "60000",
      }),
    ).toEqual({ intervalMs: 60_000 });
    expect(() =>
      podmanWorkerCleanupFromEnv({ SANDCASTLE_PODMAN_WORKER_CLEANUP: "yes" }),
    ).toThrow("must be 0 or 1");
    for (const bad of ["9999", "86400001", "1e5", "-1", "abc"])
      expect(() =>
        podmanWorkerCleanupFromEnv({
          SANDCASTLE_PODMAN_WORKER_CLEANUP: "1",
          SANDCASTLE_PODMAN_WORKER_CLEANUP_INTERVAL_MS: bad,
        }),
      ).toThrow("10000 to 86400000");
  });
});

describe("defaultImageName()", () => {
  it("derives image name from repo directory", () => {
    expect(defaultImageName("/home/user/my-repo")).toBe("sandcastle:my-repo");
  });

  it("lowercases and sanitizes the directory name", () => {
    expect(defaultImageName("/home/user/My Repo!")).toBe("sandcastle:my-repo-");
  });

  it("handles trailing slashes", () => {
    expect(defaultImageName("/home/user/repo/")).toBe("sandcastle:repo");
  });

  it("falls back to 'local' for empty path", () => {
    expect(defaultImageName("")).toBe("sandcastle:local");
  });
});
