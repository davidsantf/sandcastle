---
"@ai-hero/sandcastle": patch
---

`githubCliTransport` now includes a recognized HTTP status (403, 404 or 429) in its read-failure error, like the GitHub workflow transport. The `readiness.unprotectedTarget` opt-in now works for callers that use this transport. Every other failure still leaves readiness `unknown`.
