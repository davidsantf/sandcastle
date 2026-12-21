---
"@ai-hero/sandcastle": patch
---

Podman workers are now labelled as Sandcastle-managed with their creating
process instance plus optional caller `labels`, and the new
`removeStalePodmanWorkers({ scope })` removes workers in a scope that were
orphaned by a previous process. On Windows, sandboxes created from a host repo
that is itself a linked worktree no longer pass the host worktree's `.git`
pointer through as a Windows-path mount, which made `podman run` (and other
bind-mount providers) fail.
