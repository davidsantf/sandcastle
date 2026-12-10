---
"@ai-hero/sandcastle": patch
---

Reduce false native local-orchestration startup failures caused by transient Azure CLI command delays by increasing the per-command timeout and retrying one transient `cli-command-failed` auth call before failing closed.
