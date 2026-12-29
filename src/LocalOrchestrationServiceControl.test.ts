import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  chmodSync,
} from "node:fs";
import net from "node:net";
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
  createLocalOrchestrationStartupArtifact,
} from "./LocalOrchestrationServiceControl.js";
import {
  startLocalOrchestrationService,
  type LocalOrchestrationServiceHandle,
} from "./LocalOrchestrationService.js";
import {
  closeMemoryServiceStores,
  localServiceConfiguration,
  memoryServiceStore,
  waitForServiceCondition,
} from "./LocalOrchestrationServiceTestSupport.js";

const folders: string[] = [];
const handles: LocalOrchestrationServiceHandle[] = [];
const channels: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  for (const channel of channels.splice(0)) await channel.close();
  closeMemoryServiceStores();
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});
const folder = () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "sandcastle-control-"));
  folders.push(directory);
  const controls = path.join(directory, "controls");
  createControlDirectory(controls);
  return controls;
};

function windowsScript(filename: string, script: string): string {
  return execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference='Stop'; ${script}`,
    ],
    {
      env: { ...process.env, CONTROL_TEST_PATH: filename },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    },
  ).trim();
}

function windowsSecurity(filename: string): {
  descriptor: string;
  ownerIsUser: boolean;
  protected: boolean;
  onlyUserAllow: boolean;
} {
  return JSON.parse(
    windowsScript(
      filename,
      [
        "$identity=[System.Security.Principal.WindowsIdentity]::GetCurrent()",
        "try {",
        "$acl=if([System.IO.Directory]::Exists($env:CONTROL_TEST_PATH)){[System.IO.Directory]::GetAccessControl($env:CONTROL_TEST_PATH)}else{[System.IO.File]::GetAccessControl($env:CONTROL_TEST_PATH)}",
        "$rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' })",
        "[pscustomobject]@{",
        "descriptor=$acl.GetSecurityDescriptorSddlForm('Owner,Group,Access');",
        "ownerIsUser=($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq $identity.User.Value);",
        "protected=$acl.AreAccessRulesProtected;",
        "onlyUserAllow=($rules.Count -eq 1 -and $rules[0].IdentityReference.Value -eq $identity.User.Value)",
        "} | ConvertTo-Json -Compress",
        "} finally { $identity.Dispose() }",
      ].join("\n"),
    ),
  );
}

describe("private authenticated local controls", () => {
  it.runIf(process.platform === "win32")(
    "creates private current-user-owned controls without changing the existing parent",
    async () => {
      const parent = folder();
      const before = windowsSecurity(parent).descriptor;
      const directory = path.join(parent, "new controls");
      const configuration = localServiceConfiguration();
      const handle = await startLocalOrchestrationService({
        configuration,
        store: memoryServiceStore(),
        tick: async () => undefined,
      });
      handles.push(handle);
      const options = { directory, workspaceId: configuration.id };
      channels.push(
        await startLocalOrchestrationControlChannel(handle, options),
      );
      const descriptor = path.join(
        directory,
        `${orchestrationServiceDigest(options.workspaceId)}.control.json`,
      );
      for (const filename of [directory, descriptor]) {
        const observed = windowsSecurity(filename);
        expect(observed.ownerIsUser).toBe(true);
        expect(observed.protected).toBe(true);
        expect(observed.onlyUserAllow).toBe(true);
      }
      expect(windowsSecurity(parent).descriptor === before).toBe(true);
      const content = readFileSync(descriptor, "utf8");
      expect(() =>
        writeNewControlFile(descriptor, "must not overwrite"),
      ).toThrow("creation-failed");
      expect(readFileSync(descriptor, "utf8") === content).toBe(true);
      expect(
        (await sendLocalOrchestrationControl(options, { action: "status" }))
          .ownerId,
      ).toBe(handle.status().ownerId);
    },
    30_000,
  );

  it
    .runIf(process.platform === "win32")
    .each(["directory", "descriptor"] as const)(
    "rejects an existing broad Windows %s without repairing its security",
    async (kind) => {
      const root = folder();
      const directory = kind === "directory" ? path.join(root, "broad") : root;
      const configuration = localServiceConfiguration();
      const filename =
        kind === "directory"
          ? directory
          : path.join(
              directory,
              `${orchestrationServiceDigest(configuration.id)}.control.json`,
            );
      // Deliberately unsafe disposable fixture, initialized at creation only.
      windowsScript(
        filename,
        [
          "$identity=[System.Security.Principal.WindowsIdentity]::GetCurrent()",
          "try {",
          `$security=New-Object System.Security.AccessControl.${kind === "directory" ? "DirectorySecurity" : "FileSecurity"}`,
          "$security.SetOwner($identity.User)",
          "$security.SetAccessRuleProtection($true,$false)",
          "$security.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($identity.User,'FullControl','Allow')))",
          "$everyone=New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')",
          "$security.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($everyone,'Read','Allow')))",
          kind === "directory"
            ? "[System.IO.Directory]::CreateDirectory($env:CONTROL_TEST_PATH,$security) | Out-Null"
            : "$stream=New-Object System.IO.FileStream($env:CONTROL_TEST_PATH,[System.IO.FileMode]::CreateNew,[System.Security.AccessControl.FileSystemRights]::Write,[System.IO.FileShare]::None,4096,[System.IO.FileOptions]::None,$security); $stream.Dispose()",
          "} finally { $identity.Dispose() }",
        ].join("; "),
      );
      const before = windowsSecurity(filename).descriptor;
      const handle = await startLocalOrchestrationService({
        configuration,
        store: memoryServiceStore(),
        tick: async () => undefined,
      });
      handles.push(handle);
      await expect(
        startLocalOrchestrationControlChannel(handle, {
          directory,
          workspaceId: configuration.id,
        }),
      ).rejects.toThrow("control-path-privacy-unverified");
      expect(windowsSecurity(filename).descriptor === before).toBe(true);
    },
    30_000,
  );

  it("uses the real OS channel for status, pause, narrow focus, resume, and stop", async () => {
    const configuration = localServiceConfiguration();
    const options = { directory: folder(), workspaceId: configuration.id };
    let passes = 0;
    const handle = await startLocalOrchestrationService({
      configuration,
      store: memoryServiceStore(),
      tick: async () => {
        passes++;
      },
    });
    handles.push(handle);
    const channel = await startLocalOrchestrationControlChannel(
      handle,
      options,
    );
    channels.push(channel);
    expect(
      (await sendLocalOrchestrationControl(options, { action: "status" }))
        .ownerId,
    ).toBe(handle.status().ownerId);
    expect(
      (await sendLocalOrchestrationControl(options, { action: "pause" })).state,
    ).toBe("paused");
    const count = passes;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(passes).toBe(count);
    expect(
      (
        await sendLocalOrchestrationControl(options, {
          action: "focus",
          focus: {
            ...configuration.focus,
            maxConcurrency: 1,
            priorities: { app: 42 },
          },
        })
      ).focus.maxConcurrency,
    ).toBe(1);
    await expect(
      sendLocalOrchestrationControl(options, {
        action: "focus",
        focus: { ...configuration.focus, mode: "execute" },
      }),
    ).rejects.toThrow("control-rejected");
    await sendLocalOrchestrationControl(options, { action: "resume" });
    await waitForServiceCondition(() => passes > count);
    expect(
      (await sendLocalOrchestrationControl(options, { action: "stop" })).state,
    ).toBe("stopped");
  }, 30_000);

  it("rejects forged controls without state changes or credential disclosure", async () => {
    const configuration = localServiceConfiguration();
    const options = { directory: folder(), workspaceId: configuration.id };
    const handle = await startLocalOrchestrationService({
      configuration,
      store: memoryServiceStore(),
      tick: async () => undefined,
    });
    handles.push(handle);
    channels.push(await startLocalOrchestrationControlChannel(handle, options));
    const filename = readdirSync(options.directory).find((name) =>
      name.endsWith(".json"),
    )!;
    const descriptor = JSON.parse(
      readFileSync(path.join(options.directory, filename), "utf8"),
    );
    const lines: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(descriptor.endpoint);
      socket.on("error", reject);
      socket.on("data", (chunk) => {
        lines.push(chunk.toString());
        if (lines.length === 1)
          socket.write(
            JSON.stringify({
              command: { action: "pause" },
              proof: "0".repeat(64),
            }) + "\n",
          );
      });
      socket.on("end", resolve);
    });
    expect(handle.status().state).not.toBe("paused");
    expect(lines.join("")).not.toContain(descriptor.secret);
    expect(lines.join("")).toContain("control-rejected");
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "refuses a broadly accessible POSIX control directory",
    async () => {
      const directory = folder();
      chmodSync(directory, 0o755);
      const handle = await startLocalOrchestrationService({
        configuration: localServiceConfiguration(),
        store: memoryServiceStore(),
        tick: async () => undefined,
      });
      handles.push(handle);
      await expect(
        startLocalOrchestrationControlChannel(handle, {
          directory,
          workspaceId: "fixture",
        }),
      ).rejects.toThrow("owner-only");
    },
  );
});

describe("control client against an impostor listener", () => {
  const hmac = (secret: string, value: string) =>
    createHmac("sha256", secret).update(value).digest("hex");

  async function impostor(
    behaviour: (socket: net.Socket, secret: string) => void,
    options: { foreignEndpoint?: boolean } = {},
  ) {
    const directory = folder();
    const workspaceId = `impostor-${randomUUID()}`;
    const secret = randomBytes(32).toString("hex");
    const name = `${options.foreignEndpoint ? "other" : "sandcastle"}-${randomUUID()}`;
    const endpoint =
      process.platform === "win32"
        ? `\\\\.\\pipe\\${name}`
        : path.join(
            options.foreignEndpoint ? path.dirname(directory) : directory,
            `${name}.sock`,
          );
    const received: Buffer[] = [];
    const sockets = new Set<net.Socket>();
    let connections = 0;
    const server = net.createServer((socket) => {
      connections++;
      sockets.add(socket);
      socket.on("data", (chunk: Buffer) => received.push(chunk));
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
      behaviour(socket, secret);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    channels.push({
      close: () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resolve());
        }),
    });
    writeNewControlFile(
      path.join(
        directory,
        `${orchestrationServiceDigest(workspaceId)}.control.json`,
      ),
      JSON.stringify({ endpoint, secret, ownerId: "impostor" }),
    );
    return {
      options: { directory, workspaceId },
      secret,
      connections: () => connections,
      received: () => Buffer.concat(received).toString("utf8"),
      settled: () =>
        waitForServiceCondition(() => connections > 0 && sockets.size === 0),
    };
  }

  it("refuses a listener that cannot prove the secret and sends it nothing", async () => {
    const fake = await impostor((socket) => {
      const challenge = randomBytes(32).toString("hex");
      socket.write(
        JSON.stringify({
          challenge,
          proof: hmac(randomBytes(32).toString("hex"), `server:${challenge}`),
        }) + "\n",
      );
    });
    await expect(
      sendLocalOrchestrationControl(fake.options, { action: "pause" }),
    ).rejects.toThrow("control-server-authentication-failed");
    await fake.settled();
    expect(fake.received()).toBe("");
  }, 30_000);

  it("refuses a response whose proof is forged", async () => {
    const fake = await impostor((socket, secret) => {
      const challenge = randomBytes(32).toString("hex");
      socket.write(
        JSON.stringify({
          challenge,
          proof: hmac(secret, `server:${challenge}`),
        }) + "\n",
      );
      socket.once("data", () =>
        socket.end(
          JSON.stringify({
            body: JSON.stringify({ status: { state: "paused" } }),
            proof: "0".repeat(64),
          }) + "\n",
        ),
      );
    });
    await expect(
      sendLocalOrchestrationControl(fake.options, { action: "pause" }),
    ).rejects.toThrow("control-response-authentication-failed");
    await fake.settled();
    expect(fake.received()).toContain('"action":"pause"');
    expect(fake.received()).not.toContain(fake.secret);
  }, 30_000);

  it("refuses a squatter that ends without a challenge and sends it nothing", async () => {
    const fake = await impostor((socket) => socket.end());
    await expect(
      sendLocalOrchestrationControl(fake.options, { action: "pause" }),
    ).rejects.toThrow("control-ended-without-response");
    await fake.settled();
    expect(fake.received()).toBe("");
  }, 30_000);

  it("refuses a descriptor naming a non-Sandcastle endpoint without connecting", async () => {
    const fake = await impostor(
      (socket) => {
        socket.end();
      },
      { foreignEndpoint: true },
    );
    await expect(
      sendLocalOrchestrationControl(fake.options, { action: "pause" }),
    ).rejects.toThrow("invalid-private-control-descriptor");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.connections()).toBe(0);
  }, 30_000);
});

describe("startup preview, never registration", () => {
  it.each(["win32", "linux", "darwin"] as const)(
    "generates reviewable %s startup artifacts without installing",
    (platform) => {
      const artifact = createLocalOrchestrationStartupArtifact({
        platform,
        executable: process.execPath,
        args: [
          "--import",
          "tsx",
          "a script with spaces",
          'quote"inside',
          "amp&less<",
        ],
        workingDirectory: process.cwd(),
      });
      expect(artifact.diagnostic).toContain("Preview only");
      expect(artifact.content).toContain(
        platform === "linux" ? "[Service]" : "<?xml",
      );
      if (platform !== "linux")
        expect(artifact.content).toContain("amp&amp;less&lt;");
      if (platform === "win32") {
        expect(artifact.content).toContain("LeastPrivilege");
        expect(artifact.content).toContain("UTF-8");
      }
    },
  );
  it("rejects line injection and unsupported OS startup honestly", () => {
    expect(() =>
      createLocalOrchestrationStartupArtifact({
        executable: process.execPath,
        args: ["\nmalicious"],
        workingDirectory: process.cwd(),
      }),
    ).toThrow("single-line");
    expect(() =>
      createLocalOrchestrationStartupArtifact({
        platform: "freebsd",
        executable: process.execPath,
        args: [],
        workingDirectory: process.cwd(),
      }),
    ).toThrow("unsupported");
  });
});
