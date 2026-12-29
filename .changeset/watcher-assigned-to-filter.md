---
"@ai-hero/sandcastle": minor
---

Add an opt-in `assigned-to` discovery filter to the DevSquad ADO watcher. It matches a host-normalized `System.AssignedTo` identity (`one-of`) or a known unassigned item (`unassigned`) from the new `assignedTo` fact. The existing `team` filter and its `assignment` alias are unchanged.
