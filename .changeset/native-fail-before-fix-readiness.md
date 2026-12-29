---
"@ai-hero/sandcastle": minor
---

Add opt-in fail-before-fix proof to native PR readiness through `followup.readiness.failBeforeFix`. For PRs declared as bug fixes, the host runs registered local checks on the merge-base, with the PR's changed test files copied in, and on the exact head. It records the outcome as one display-only readiness line per head. `proved` is evidence, not approval, and readiness state is unchanged.
