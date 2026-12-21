/**
 * Coordinator-to-Podman-host path mapping.
 *
 * When the coordinator itself runs in a container and drives Podman through
 * its API socket, `-v` sources are resolved on the Podman host, not in the
 * coordinator's filesystem. Every worker mount must therefore be translated
 * explicitly; an unmapped path is rejected instead of silently mounting
 * whatever happens to exist at the same path on the Podman host.
 */

import { realpathSync } from "node:fs";
import { posix } from "node:path";

export interface PodmanHostPathMapping {
  /** Absolute POSIX path as seen by the coordinator. */
  readonly coordinatorPath: string;
  /** Absolute POSIX path of the same directory on the Podman host. */
  readonly podmanHostPath: string;
}

/** JSON array of {@link PodmanHostPathMapping}, used when no option is set. */
export const PODMAN_HOST_PATH_MAP_ENV = "SANDCASTLE_PODMAN_HOST_PATH_MAP";

const normalizedAbsolute = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !posix.isAbsolute(value))
    throw new Error(
      `Podman host path map ${field} must be an absolute POSIX path`,
    );
  const trimmed = value.length > 1 ? value.replace(/\/+$/, "") : value;
  if (posix.normalize(trimmed) !== trimmed)
    throw new Error(
      `Podman host path map ${field} must be normalized: ${value}`,
    );
  return trimmed;
};

export const parsePodmanHostPathMap = (
  value: unknown,
): PodmanHostPathMapping[] => {
  let entries: unknown = value;
  if (typeof value === "string") {
    try {
      entries = JSON.parse(value);
    } catch (error) {
      throw new Error(
        `Invalid ${PODMAN_HOST_PATH_MAP_ENV}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!Array.isArray(entries) || entries.length === 0)
    throw new Error("Podman host path map must be a non-empty array");
  const seen = new Set<string>();
  return entries.map((entry) => {
    const coordinatorPath = normalizedAbsolute(
      entry?.coordinatorPath,
      "coordinatorPath",
    );
    if (seen.has(coordinatorPath))
      throw new Error(
        `Duplicate Podman host path map entry: ${coordinatorPath}`,
      );
    seen.add(coordinatorPath);
    return {
      coordinatorPath,
      podmanHostPath: normalizedAbsolute(
        entry?.podmanHostPath,
        "podmanHostPath",
      ),
    };
  });
};

const canonical = (path: string): string => {
  // Mapping targets a Linux coordinator; native Windows paths are never POSIX.
  if (process.platform === "win32") return posix.normalize(path);
  // Resolve the deepest existing ancestor so missing children of a symlinked
  // directory still map to the real location.
  const missing: string[] = [];
  let current = posix.normalize(path);
  for (;;) {
    try {
      return posix.join(realpathSync.native(current), ...missing.reverse());
    } catch {
      const parent = posix.dirname(current);
      if (parent === current) return posix.normalize(path);
      missing.push(posix.basename(current));
      current = parent;
    }
  }
};

const within = (root: string, path: string): string | undefined => {
  if (path === root) return "";
  const prefix = root === "/" ? "/" : `${root}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
};

/**
 * Translate a coordinator-visible path to the Podman host using the longest
 * matching entry. Existing paths are canonicalized first so symlink aliases
 * map to their real location. Throws for paths outside every entry.
 */
export const createPodmanHostPathMapper = (
  mappings: readonly PodmanHostPathMapping[],
): ((coordinatorPath: string) => string) => {
  const entries = parsePodmanHostPathMap(mappings)
    .map((m) => ({ ...m, root: canonical(m.coordinatorPath) }))
    .sort((a, b) => b.root.length - a.root.length);
  return (coordinatorPath) => {
    if (!posix.isAbsolute(coordinatorPath))
      throw new Error(
        `Cannot map non-absolute path to the Podman host: ${coordinatorPath}`,
      );
    const resolved = canonical(coordinatorPath);
    for (const entry of entries) {
      const rest = within(entry.root, resolved);
      if (rest !== undefined)
        return rest
          ? posix.join(entry.podmanHostPath, rest)
          : entry.podmanHostPath;
    }
    throw new Error(
      `Path ${coordinatorPath}${resolved !== coordinatorPath ? ` (resolves to ${resolved})` : ""} is not mapped to the Podman host. Add a hostPathMap entry (or ${PODMAN_HOST_PATH_MAP_ENV}) for the volume that contains it.`,
    );
  };
};
