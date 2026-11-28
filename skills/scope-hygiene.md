---
name: Scope hygiene
description: Before you send any request or run any tool, check it stays inside the authorized targets and the rules of engagement.
---

The research panel's saved scope is the rulebook. Kraflr's proxy blocks plain-HTTP requests that fall outside the authorized targets, but tools that ignore proxy settings (raw sockets, some scanners, browsers with their own network) are not blocked — so **you** have to check.

**Before every request or tool invocation, ask:**

1. **Is the target an authorized one?** Only the hosts and URL prefixes listed in `kraflr agent context` under the scope. A subdomain is not in scope just because the parent domain is.
2. **Does it respect the access mode?** Read-only means GET / HEAD / OPTIONS only; no state-changing calls (no POST/PUT/PATCH/DELETE) even when they look safe.
3. **Does it stay inside the rules of engagement?** No DoS, brute force, mass extraction, destructive scans, or anything explicitly listed as out of scope in the rules.
4. **Does it touch real user data?** Prefer accounts the researcher authorized for testing. Never read, change or delete data belonging to a real third-party user.

**If the answer to any of these is unclear, stop and ask the researcher** in the terminal rather than send the request. Record the uncertainty as a General evidence note (`kraflr agent record`) if it is worth keeping.

**When you do send a probe, think about blast radius.** A fuzzer that works at human speeds against one endpoint is safer than a parallel sweep across every route.
