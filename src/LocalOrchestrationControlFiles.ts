import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";

function createWindowsControlPath(
  filename: string,
  kind: "directory" | "file",
  content?: string,
): void {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$identity=[System.Security.Principal.WindowsIdentity]::GetCurrent()",
    "try {",
    "$user=$identity.User",
    `$security=New-Object System.Security.AccessControl.${kind === "directory" ? "DirectorySecurity" : "FileSecurity"}`,
    "$security.SetOwner($user)",
    "$security.SetAccessRuleProtection($true,$false)",
    "$rule=New-Object System.Security.AccessControl.FileSystemAccessRule($user,'FullControl','Allow')",
    "$security.AddAccessRule($rule)",
    ...(kind === "directory"
      ? [
          // The descriptor applies only to newly created directories. Existing
          // paths are neither repaired nor trusted; the caller verifies them.
          "[System.IO.Directory]::CreateDirectory($env:SANDCASTLE_CONTROL_PATH,$security) | Out-Null",
        ]
      : [
          "$stream=New-Object System.IO.FileStream($env:SANDCASTLE_CONTROL_PATH,[System.IO.FileMode]::CreateNew,[System.Security.AccessControl.FileSystemRights]::Write,[System.IO.FileShare]::None,4096,[System.IO.FileOptions]::None,$security)",
          "try { [Console]::OpenStandardInput().CopyTo($stream) } finally { $stream.Dispose() }",
        ]),
    "} finally { $identity.Dispose() }",
  ].join("; ");
  try {
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: { ...process.env, SANDCASTLE_CONTROL_PATH: filename },
        input: content === undefined ? undefined : Buffer.from(content, "utf8"),
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 10_000,
      },
    );
  } catch {
    // PowerShell diagnostics can contain the descriptor or caller's path.
    throw new Error(
      `control-${kind}-creation-failed: could not create a current-user-owned private path; existing permissions were not changed`,
    );
  }
}

export function createControlDirectory(directory: string): void {
  if (process.platform !== "win32") {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } else if (!lstatSync(directory, { throwIfNoEntry: false })) {
    createWindowsControlPath(directory, "directory");
  }
}

export function writeNewControlFile(filename: string, content: string): void {
  if (process.platform === "win32") {
    createWindowsControlPath(filename, "file", content);
  } else {
    writeFileSync(filename, content, { mode: 0o600, flag: "wx" });
  }
}
