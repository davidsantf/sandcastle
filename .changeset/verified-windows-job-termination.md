---
"@ai-hero/sandcastle": patch
---

On native Windows, bounded direct host workers now run inside a kill-on-close
Job Object, and the host confirms that no worker process remains before it
settles. A process that outlives the worker's normal exit is terminated and the
outcome is reported as unknown. Orphaned descendants are terminated too, and
termination that cannot be confirmed fails closed. The Job Object sets no CPU or
memory limits.
