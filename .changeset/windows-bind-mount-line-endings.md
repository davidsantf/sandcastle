---
"@ai-hero/sandcastle": patch
---

Fail early when a Windows bind-mount checkout has CRLF files that Linux Git could misreport as modified. The error identifies an affected file and explains how to fix the checkout without changing Git settings automatically.
