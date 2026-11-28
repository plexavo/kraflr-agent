---
name: Lead discipline
description: Keep lead records current — record, confirm with severity, or kill — the moment you know, without being asked.
---

Keep the Leads list exactly in sync with what you actually know about the target. Do not wait to be asked; record as you go.

**When you see a concrete hypothesis of a flaw**, record it immediately with one command:

```
kraflr agent lead --title "..." --path "..." \
  --plain "non-expert sentence or two: what might be wrong, who could be affected, why it matters" \
  --why "technical detail: what you observed, where, how it could be reached" \
  --hypothesis "..." --attack "..." --impact "..."
```

**When your own test reproduces the flaw with a control case**, move the lead to Findings:

```
kraflr agent confirm <lead-id> --proof "the real request/response or command/output" \
  --control "the control case and how it differed" \
  --severity critical|high|medium|low
```

Severity is real impact (data someone else owns, auth bypass, RCE → critical; narrower access-control flaw → high; information leak → medium; low-impact issue → low), not how interesting the bug is.

**When your own test rules a lead out**, record that too:

```
kraflr agent kill <lead-id> --tested "what you tried and what came back" \
  --reason "why that rules the flaw out"
```

For a dead end that was never a lead, pass `--title` and `--path` instead of the ID.

**Never silently abandon a lead.** If a hunch dies after you tested it, kill it. If it holds up, keep working on it. If the researcher moved a lead's status, you cannot touch it again — report what you saw and let them decide.
