---
"@ai-hero/sandcastle": patch
---

Post-PR follow-up replies now fail closed instead of publishing secret-shaped content (GitHub classic or fine-grained tokens, bearer headers or private keys) that a worker echoed from captured feedback or validation logs. The reply is withheld before any feedback-effect record or GitHub write. Workflow issue comments and the optional PR readiness comment use the same check, which now also catches fine-grained `github_pat_` tokens.
