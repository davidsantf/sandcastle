---
"@ai-hero/sandcastle": patch
---

Re-enumerate ledger generations once when concurrent publication removes the
generation selected by a reader. Require a strictly newer, fully validated
generation and retain failure on unexplained deletion or unsafe storage.
