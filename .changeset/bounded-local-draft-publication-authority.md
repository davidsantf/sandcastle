---
"@ai-hero/sandcastle": minor
---

Add an opt-in `publicationAuthority: "bounded-local-policy"` setting on trusted-local-reviewed change-request rules. When enabled, a current bounded-local policy decision can authorize draft PR publication without a human plan approval; it is off by default, and exact-head human PR approval remains required before a PR becomes ready or is merged.
