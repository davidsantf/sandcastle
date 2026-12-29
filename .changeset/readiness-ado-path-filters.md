---
"@ai-hero/sandcastle": minor
---

ADO exact-head readiness now evaluates required-reviewer policies with path filters instead of reporting them `unknown`. A policy whose filter matches a changed path requires its reviewers; a policy that matches none is skipped only when ADO also evaluates it as not applicable. Exclusion filters, unsupported filter syntax, 2000 or more changed files and incomplete change lists keep readiness `unknown`.
