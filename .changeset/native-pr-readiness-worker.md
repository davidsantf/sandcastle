---
"@ai-hero/sandcastle": minor
---

Add opt-in exact-head readiness to the native PR follow-up worker through `followup.readiness`. When nothing is left to fix, the worker runs registered local checks for the current PR head and observes readiness. It can maintain one evidence comment on the PR, edited in place. `ready` requires an authorized human approval on that exact head. The worker never approves, merges or closes anything.
