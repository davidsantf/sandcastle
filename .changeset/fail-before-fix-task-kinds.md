---
"@ai-hero/sandcastle": minor
---

Native fail-before-fix readiness evidence can now classify tasks by approved issue labels with optional `failBeforeFix.kindLabels`. Feature tasks record `not-assessed`. Documentation tasks record `not-assessed` only when the host verifies that the diff touches documentation files only. Refactors are refused if they remove test lines or break protected checks. Labels that are unclassified or conflicting record `unknown`.
