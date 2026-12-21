---
"@ai-hero/sandcastle": minor
---

Add `getPullRequestCompletionStatus` to the ADO MCP adapter (enabled by an
optional `pullRequestStatus` decoder) and `mapAdoPullRequestCompletionStatus`,
which map Azure DevOps PR status and reviewer votes onto the
`finalizeDevSquadAdoWorkItem` completion seam and fail closed on unknown states.
