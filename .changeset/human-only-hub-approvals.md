---
"@ai-hero/sandcastle": patch
---

The GitHub orchestration hub no longer counts bot approvals toward a required PR review. Only the latest approve, request-changes or dismiss review from each reviewer is considered, so a later comment neither hides an earlier approval nor clears a change request.
