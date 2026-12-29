---
"@ai-hero/sandcastle": minor
---

The ADO orchestration hub now names each reason its policies are unknown, through `unknownPolicies`. Reviewer policies are named `ado-human-gate:<id>`. `policiesKnown` keeps its meaning, but a minimum-reviewer or required-reviewer policy now always reports it as false. Exact-head readiness gains an internal ADO human gate that counts only votes reset on push at the head. The PR worker still observes GitHub only.
