---
"@ai-hero/sandcastle": patch
---

Resume an interrupted GitHub branch-and-PR publication in the native workspace tick using the same named fences as `publish-reviewed`. A crossed push or PR-create fence keeps the task pending at verify only while a read-only check proves the remote can still resume it: either no PR exists and the branch is at the approved revision, or exactly one attested PR can be adopted. After a crash, a restart re-arms the exact recovered verify registration under the same read-only check. A moved or different head, an unmarked PR, ADO, and an in-process cancellation all stay `unknown`. Recovery never invokes a worker and never pushes or creates a PR a second time.
