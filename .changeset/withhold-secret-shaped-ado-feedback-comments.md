---
"@ai-hero/sandcastle": patch
---

`runAdoFeedbackLoop` now fails closed instead of writing a work-item comment that contains secret-shaped content (GitHub tokens, bearer headers or private keys) copied from CI-check or review summaries.
