---
"@ai-hero/sandcastle": minor
---

Harden the Podman sandbox provider. Environment values are now passed to
`podman run` through a temporary owner-only `--env-file` (multi-line values via
the Podman client's environment) instead of `-e KEY=value`, so secrets no longer
appear in argv or process listings. Mounting a Podman or Docker control socket,
a Windows engine named pipe, or a directory that contains a known engine socket
(after resolving symlinks) is now rejected with a clear error, so sandboxed
agents cannot drive the host container engine.
