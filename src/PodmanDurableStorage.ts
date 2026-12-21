/**
 * Durable-state preflight for the Podman coordinator reference deployment.
 *
 * The coordinator's canonical SQLite journal relies on POSIX locking, atomic
 * rename and fsync semantics. A Podman machine forwards Windows/macOS host
 * directories over 9p/virtiofs, and containers without a volume write to the
 * image overlay; neither is acceptable for durable workflow state. Only a
 * Linux-local filesystem owned by the coordinator user passes.
 */

import fs from "node:fs";

/** Environment variable that opts the workspace store into this preflight. */
export const DURABLE_PROFILE_ENV = "SANDCASTLE_DURABLE_PROFILE";
export const PODMAN_DURABLE_PROFILE = "podman";

const ACCEPTED_FILESYSTEMS: ReadonlyMap<number, string> = new Map([
  [0xef53, "ext4"],
  [0x58465342, "xfs"],
  [0x9123683e, "btrfs"],
]);

const KNOWN_REJECTED_FILESYSTEMS: ReadonlyMap<number, string> = new Map([
  [0x01021997, "9p (host share, e.g. Podman machine or WSL drive mount)"],
  [0x65735546, "fuse/virtiofs (host share)"],
  [0x6969, "nfs (network share)"],
  [0xff534d42, "cifs (network share)"],
  [0xfe534d42, "smb2 (network share)"],
  [0x517b, "smb (network share)"],
  [0x794c7630, "overlayfs (container image layer, not a volume)"],
  [0x01021994, "tmpfs (not persistent)"],
]);

export interface DurableStorageProbe {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly statfs: (path: string) => { type: number };
  readonly stat: (path: string) => { uid: number; mode: number };
}

const defaultProbe = (): DurableStorageProbe => ({
  platform: process.platform,
  uid: process.getuid?.(),
  statfs: (path) => fs.statfsSync(path),
  stat: (path) => fs.statSync(path),
});

export const isPodmanDurableProfile = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  const value = env[DURABLE_PROFILE_ENV];
  if (value === undefined || value === "") return false;
  if (value !== PODMAN_DURABLE_PROFILE)
    throw new Error(
      `Unsupported ${DURABLE_PROFILE_ENV} '${value}'. The only supported durable container profile is '${PODMAN_DURABLE_PROFILE}'.`,
    );
  return true;
};

/**
 * Throw unless `directory` is a Linux-local filesystem owned by the current
 * user and not writable by group or others. Native Windows is rejected
 * explicitly rather than falling back to an unverified profile.
 */
export const assertPodmanDurableStorage = (
  directory: string,
  probe: DurableStorageProbe = defaultProbe(),
): void => {
  if (probe.platform !== "linux" || probe.uid === undefined)
    throw new Error(
      `The Podman durable profile is not supported on native ${probe.platform}. Run the coordinator inside the Podman reference container or on a Linux/WSL host with a Linux-local filesystem.`,
    );
  const { type } = probe.statfs(directory);
  if (!ACCEPTED_FILESYSTEMS.has(type)) {
    const known = KNOWN_REJECTED_FILESYSTEMS.get(type);
    throw new Error(
      `Durable workspace state at ${directory} is on ${known ?? `an unverified filesystem (type 0x${type.toString(16)})`}. Use a Podman named volume or another Linux-local ext4/xfs/btrfs directory.`,
    );
  }
  const stats = probe.stat(directory);
  if (stats.uid !== probe.uid)
    throw new Error(
      `Durable workspace directory ${directory} is owned by uid ${stats.uid}, not the coordinator uid ${probe.uid}. Fix ownership (for example mount the volume with :U) before starting.`,
    );
  if ((stats.mode & 0o022) !== 0)
    throw new Error(
      `Durable workspace directory ${directory} is writable by group or others (mode ${(stats.mode & 0o777).toString(8)}). Restrict it to the coordinator user.`,
    );
};
