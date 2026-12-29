---
"@ai-hero/sandcastle": minor
---

Add an opt-in for GitHub readiness on an unprotected target branch. When `readiness.unprotectedTarget` names exactly the source repository and target branch, a verified branch with no protection or applicable rules has a known policy. That policy still requires one authorized human approval from someone other than the author on the exact head. By default, and on any unverifiable response, readiness remains `unknown`.
