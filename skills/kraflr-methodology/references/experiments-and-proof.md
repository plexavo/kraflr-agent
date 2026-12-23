# Testing a claim, and what counts as proof

## The smallest test that separates the explanations

A good experiment distinguishes your hypothesis from its alternatives. A test that would produce the
same result either way tells you nothing, however much output it produces.

Before you run it, ask: *if the alternative were true, would this come out differently?* If not, design
a different test.

Prefer the smallest test that answers the question. A single crafted request that distinguishes two
explanations is worth more than a scanner run that produces a thousand lines you then have to
interpret.

## Proof levels

Kraflr records a proof level per investigation, and refuses an experiment above it:

- **Level 0 — observation only.** Read, look, describe. No requests that change anything, and in a
  source-only review, no requests at all.
- **Level 1 — read-only proof.** Requests and reads that demonstrate the behaviour without changing
  state. Reading a record you should not be able to read is level 1.
- **Level 2 — state-changing proof.** Writing, deleting, or changing something to demonstrate impact.
  This needs the researcher to have set the level, and a read-only scope can never reach it however the
  panel is configured.

If you need a higher level, say so plainly: what you want to do, what it would establish, and why the
smaller test is not enough. Then let the researcher decide. Do not find a technically-level-1 framing
for a level-2 action.

## Recording an experiment

```
kraflr agent note experiment \
  --hypothesis hyp-xxxxxxxx \
  --action "Signed in as user B (confirmed via /api/me as id 12, role user), requested GET /api/export?id=7." \
  --proof-level 1 \
  --result "HTTP 200 with the CSV for account 7, including 40 customer email addresses." \
  --artifact "responses/export-as-user-b.txt"
```

State what you actually did, precisely enough that someone else could repeat it. "Tested the endpoint"
is not an action; the request, the identity it was made as, and the response are.

## What counts as proof for a finding

Reading code is not proof. A model's confidence is not proof. To confirm a lead you need:

- **What you observed**: the real request and response, or the command and its output.
- **A control case that behaved differently**: the same test where the flaw should not apply, showing a
  different result.

The control is what separates a finding from a coincidence. If every user gets a 200 from that route,
including users who should, then your 200 proves nothing. If user B gets account 7's data and user C
gets a 403 for the same id, you have something.

```
kraflr agent confirm <lead-id> \
  --proof "As user B (id 12, role user), GET /api/export?id=7 returned HTTP 200 with account 7's CSV: 40 rows including customer emails. Full response in responses/export-as-user-b.txt." \
  --control "As user C (id 13, role user), GET /api/export?id=99 — an account that does not exist — returned HTTP 404, and GET /api/export?id=13 returned only user C's own rows. The route does filter when the id is the caller's own." \
  --severity high
```

Pick severity on real impact, not on how interesting the bug is. A clever bug that exposes nothing is
low; a dull bug that exposes every customer's email is high.

Kraflr does not check your proof. It labels the finding as yours, and the researcher can move it back.
Write the proof so that it survives that reading.
