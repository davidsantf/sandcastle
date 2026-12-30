---
"@ai-hero/sandcastle": minor
---

Add opt-in bounded idle backoff for the local orchestration service. Set `pollBackoff: { maxIntervalMs, multiplier }` in the workspace configuration, and the wait between unchanged passes grows from `pollIntervalMs` up to the ceiling. Any change, resume, focus change or configuration reload resets it. `status().pollDelayMs` reports the current wait.
