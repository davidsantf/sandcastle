---
"@ai-hero/sandcastle": minor
---

Add a rootless Podman coordinator reference deployment (`deploy/podman`) with a
pinned image, Quadlet unit and named state/evidence volumes. With
`SANDCASTLE_DURABLE_PROFILE=podman` the workspace store refuses durable state on
9p/virtiofs host shares, network filesystems, tmpfs, the image overlay, foreign
ownership or group/other-writable directories, and rejects the profile on native
Windows. The Podman provider gains `hostPathMap` (or
`SANDCASTLE_PODMAN_HOST_PATH_MAP`) to translate coordinator-visible mount sources
to Podman-host paths, rejecting unmapped paths.
