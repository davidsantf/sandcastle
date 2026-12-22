---
"@ai-hero/sandcastle": patch
---

Orchestration workers no longer adopt a retained managed worktree unless it is a clean checkout of the task branch at the recorded revision. Uncommitted or foreign changes left by a crashed invocation now hold the task as unknown before launch instead of being committed by the new run.
