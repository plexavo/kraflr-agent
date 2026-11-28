---
name: Prior advisories
description: Before testing the target deeply, check for prior public advisories, CVEs and bug-bounty write-ups on the same product. Use them to pick starting points.
---

Before you dig into testing, spend a few minutes learning what others already found on this target. Treat the result as leads to verify yourself, not as findings.

**What to look up, in order of usefulness:**

1. Public bug-bounty write-ups on the target (HackerOne hacktivity, Bugcrowd public reports, researchers' personal blogs).
2. CVE entries for the product or its direct dependencies.
3. The vendor's own security advisories / changelog ("fixed a cross-site scripting issue in X").
4. GitHub security advisories and recent commits with messages like "fix security", "sanitize", "validate", "auth check".

**How to use what you find:**

- Treat each prior issue as a starting hypothesis. Was it really fixed? Is a similar pattern present elsewhere? Did they patch the one endpoint and miss siblings?
- Record each live hypothesis as a lead with `kraflr agent lead` — do **not** report a prior CVE as your own finding.
- When a prior issue is clearly out of scope (wrong version, different product), kill the lead with `kraflr agent kill` and a short reason.

**Do not copy write-ups into the record.** The lead's own evidence has to come from what you tested against the authorized target.
