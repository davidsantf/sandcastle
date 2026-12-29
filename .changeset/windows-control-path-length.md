---
"@ai-hero/sandcastle": patch
---

Refuse Windows local-control directories whose descriptor path would reach the
260-character limit with a `control-path-too-long` error that names the path
lengths and the longest usable directory, instead of a misleading privacy error
or an unusable published descriptor. Nothing is created and no ACLs change.
