---
"@ai-hero/sandcastle": minor
---

Add opt-in automatic Podman stale-worker cleanup to `orchestrate workspace start` (`SANDCASTLE_PODMAN_WORKER_CLEANUP=1`), scoped to a durable per-journal identity and run at start and on a schedule while the service owns the journal, plus a per-user Windows scheduled task that keeps the Podman machine running.
