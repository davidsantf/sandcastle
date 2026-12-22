---
"@ai-hero/sandcastle": patch
---

Continue an interrupted GitHub branch push during `publish-reviewed` when no PR
exists. If the remote branch is absent, repeat only the create-only push of the
approved revision, so a stranded push cannot cause a second ref change. Changed
branches, existing PRs and legacy reservations stay held.
