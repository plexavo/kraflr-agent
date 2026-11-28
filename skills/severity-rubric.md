---
name: Severity rubric
description: How to pick between critical, high, medium and low on a confirmed Finding. Based on real-world impact, not novelty.
---

Severity is **real-world impact**. It is not how interesting, novel or clever the bug is. Pick the lowest level that matches what an attacker could actually achieve.

**Critical** — one of:
- Remote code execution on the target
- Full authentication bypass (access as any user without credentials)
- Access to another user's private data at scale (bulk IDOR, broken access control on a core data endpoint)
- Takeover of an administrative account or a key piece of infrastructure
- Leak of secrets that let an attacker do any of the above (long-lived credentials, master keys)

**High**:
- Access to another user's data, but narrower (one victim at a time, specific endpoints)
- Authentication or access-control flaw that needs a specific precondition but is still usable in practice
- Stored XSS in an interactive area that reaches other users
- SSRF with real internal reach
- Privilege escalation from a normal user to an elevated role

**Medium**:
- Information leaks that help an attacker plan (verbose errors, path disclosure, user enumeration)
- Reflected XSS, open redirect, missing clickjacking defences on sensitive pages
- Weak session management that still needs specific preconditions
- CSRF on state-changing actions without strong auth checks

**Low**:
- Minor hardening gaps (missing security headers on static pages, overly verbose version banners)
- Issues that rely on unlikely user actions or local attacker positioning
- Policy issues without a real impact path

If you're unsure between two levels, go with the lower one and explain the uncertainty in the proof note. The researcher adjusts if they disagree.
