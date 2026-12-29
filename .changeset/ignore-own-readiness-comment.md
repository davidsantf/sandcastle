---
"@ai-hero/sandcastle": patch
---

Stop the native PR follow-up worker from handing its own sticky readiness comment back as review feedback. The worker records the comment's node ID and passes it as an ignored thread to every watch. A handoff that references only that comment is not admitted, so it starts no repair and spends no cycle.
