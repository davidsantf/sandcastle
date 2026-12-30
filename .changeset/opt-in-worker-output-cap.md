---
"@ai-hero/sandcastle": minor
---

Add an opt-in `maxOutputBytes` to `runtime.executionControls`. When set, a trusted-local worker whose total stdout and stderr exceed the cap is terminated through the owned process-tree path and fails with `Direct process output limit exceeded; outcome is unknown`. Omitting it keeps output uncapped as before.
