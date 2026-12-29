---
"@ai-hero/sandcastle": minor
---

Add a read-only bridge from the existing ADO helpers into the DevSquad phase path.
`observeAdoFeedbackForDevSquad()` runs `runAdoFeedbackLoop()` with every work-item
write disabled, and `mapAdoFeedbackLoopToDevSquadEvidence()` maps its actionable
review comments into untrusted `runDevSquadAdoCommentFeedback()` evidence.
`prepareAdoPullRequestPublication()` / `parseAdoPullRequestPublication()`
validate `publishAdoPullRequest()` options into canonical, digest-bound content for
a host-selected `prepare` phase without creating a pull request. No new publish,
merge or phase authority is introduced.
