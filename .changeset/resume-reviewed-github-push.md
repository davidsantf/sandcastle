---
"@ai-hero/sandcastle": patch
---

Continue an interrupted GitHub branch push during `publish-reviewed` only when
the remote branch already has the approved revision and no PR exists. Never push
again; absent or changed branches, existing PRs and legacy reservations stay
held.
