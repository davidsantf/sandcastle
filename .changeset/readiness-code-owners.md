---
"@ai-hero/sandcastle": minor
---

GitHub exact-head PR readiness now evaluates "require review from code owners" for individual owners. Every changed path whose CODEOWNERS line, read at the base branch's current tip, names owners needs an authorized human approval of the head from one of them. Paths owned by a team or an email address, unsupported CODEOWNERS syntax, reported CODEOWNERS errors and more than 1000 changed files keep readiness `unknown`.
