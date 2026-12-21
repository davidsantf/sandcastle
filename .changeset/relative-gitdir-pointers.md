---
"@ai-hero/sandcastle": patch
---

Resolve relative `gitdir:` worktree pointers (from `git worktree add --relative-paths`) against the worktree's `.git` file directory instead of the process working directory, so the sandbox mounts the correct Git metadata.
