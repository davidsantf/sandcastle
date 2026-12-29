---
"@ai-hero/sandcastle": minor
---

Exact-head PR readiness now evaluates GitHub's "require approval of the most recent push" rule. An authorized human other than the latest pusher must approve the head. Any other repository policy that readiness does not evaluate, such as code-owner reviews, is named in its `unknown` reasons.
