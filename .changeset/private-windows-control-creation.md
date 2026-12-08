---
"@ai-hero/sandcastle": patch
---

Create new Windows local-control directories and descriptor files with explicit
current-user ownership and a protected user-only DACL. Preserve strict
verification and reject existing unsafe paths without repairing their
permissions or changing process tokens, privileges, or accounts.
