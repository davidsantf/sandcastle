---
"@ai-hero/sandcastle": patch
---

Reject per-run agent environment requirements that a reusable sandbox cannot
apply instead of silently ignoring them. Require an unambiguous matching
bootstrap environment for run and interactive calls, preserve cancellation and
avoid exposing environment names or values in rejection diagnostics.
