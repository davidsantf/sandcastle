---
"@ai-hero/sandcastle": minor
---

`orchestrate workspace validate --live` now reports `readiness.models`: each configured phase model as `available`, `unavailable` or `unknown`. The list comes from the installed Copilot CLI's model listing (ACP `initialize` and `session/new` only, no prompt). It never blocks readiness, and its coverage of organization policy is reported as unverified.
