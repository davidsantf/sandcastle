---
"@ai-hero/sandcastle": minor
---

ADO pull requests can now opt into exact-head readiness. On an ADO source with Azure CLI authentication, set `followup.reviewComments: "none"` and `followup.readiness.ado` with `authorizedApprovers` and an optional `deadlineMs`. The worker then validates the head locally and observes the pull request read-only within that deadline. Only votes from configured approvers bound to the head count. The worker never votes, comments, completes or merges.
