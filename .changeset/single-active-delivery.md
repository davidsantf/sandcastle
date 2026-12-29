---
"@ai-hero/sandcastle": minor
---

Limit native orchestration to one active delivery across all issues by default. A delivery stays active from admission until its PR is observed merged or closed, or an operator runs the new `workspace release-delivery` command. Further approvals stay durably queued and take freed slots oldest first. Set `focus.maxActiveDeliveries` (1-16) to allow more. Existing workspaces that already have several active deliveries keep them, but admit no new work until enough are released.
