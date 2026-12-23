# Stopping, pivoting, and why you did

Stopping is a legitimate research decision. Stopping *without writing down why* is what makes an
investigation impossible to resume, and it is the thing this part of the method exists to prevent.

## The checkpoint

A checkpoint is the written account behind a decision to pivot, to close a lead, to pause, or to ask
for a terminal stage. It has five parts, and all five are required:

```
kraflr agent checkpoint \
  --purpose closure \
  --lead <lead-id> \
  --investigated "The export route with ids from other accounts, as an ordinary user, an admin, and signed out; the list route for comparison; the service layer that builds the query." \
  --verified "Every id outside the caller's own account returns 403 before any file is read. The filter is applied in the service layer (app/exports.py:31), which both routes share." \
  --rejected "The hypothesis that the export route skips the ownership filter: it shares the filtered query with the list view. The hypothesis that admin tokens bypass it: an admin token returns the admin's own rows only." \
  --unknown "Whether a service-to-service token takes a different path into the same export. I could not get one within this scope." \
  --reason "The ownership check holds for every case reachable from here, and what remains needs credentials I do not have." \
  --stop-reason hypothesis_exhausted
```

`--unknown` is the part people want to leave blank, and it is the most valuable field in the record. It
is what the next session picks up.

## Stop reasons

- `hypothesis_exhausted` — you tested the claim and its alternatives, and it does not hold.
- `low_value` — you judge the remaining work unlikely to pay off, *with the evidence for that judgment*.
- `time_limit` — you have run out of the time you were given.
- `scope_restriction` — going further would leave the authorized scope.
- `safety` — it could not be tested safely.
- `owner_decision` — the researcher told you to stop.

`low_value` and `time_limit` are first-class answers. This method asks you to write a reason, never to
work forever. An honest "I stopped here, and here is what is left" beats a thin claim of completeness
every time.

## Ruling a lead out — the bar

"I tried some payloads and nothing happened" is not ruling a lead out. It is one experiment that
failed. To rule a lead out you have to be able to finish this sentence with real detail:

> This is safe because `<the specific control>` at `<file:line, or the behaviour you observed>`
> `<does what>` before `<the dangerous step>`, on **every** path an attacker can reach.

If you cannot name the control, the location, and show it runs on every reachable path, you have not
ruled the lead out — you have an open question. Say so (see "When you can neither confirm nor rule
out" below) instead of quietly dropping it.

### What does *not* rule a lead out

Each of these sounds like a reason the lead is dead. None of them is, on its own:

- **"It uses a well-known sanitizer / the framework escapes this / the ORM handles it."** Generic
  trust is not evidence. Confirm *that* call, with *those* arguments, in *that* context — an HTML
  escaper does nothing in a JS or attribute context; a SQL identifier quoter is not a value quoter.
- **A control on a different path.** Middleware or a check that guards the common route does not guard
  a sibling route, an internal caller, a batch job, or an admin alias that reaches the same place.
- **A control at the wrong time.** Validation *before* a redirect, an ownership check *after* the
  object was already fetched and returned — ordering bugs, not controls. Show it runs before the effect.
- **A control that can fail open.** Hardening inside a `try/except` that swallows errors, a default
  that is permissive, an allow-list empty by default — the lead is still alive.
- **A safe sibling.** One call site being guarded says nothing about the others. Each reachable site
  stands or falls on its own.
- **Missing information.** "I couldn't find a caller", "I couldn't tell if it's deployed", "I couldn't
  reach it as another tenant", "I couldn't stand up the service" — every one of these is an open
  question, **not** proof of safety. Missing evidence is missing evidence; it is not evidence of absence.
- **Difficulty.** A build that failed or credentials you do not have are reasons to record what is left
  and move on, not reasons to mark the area clean.

A negative control makes a real rule-out much stronger: send the input that *should* work if the bug
were real and show it is blocked, while a benign variant still succeeds. That separates "the control
works" from "the endpoint happens to be broken or unreachable for some unrelated reason."

## When you can neither confirm nor rule out

This is the honest, expected middle, and it is the single most common place curiosity goes quiet. You
investigated a lead, you could not confirm it, and you also could not name a control that rules it out.
Do **not** tidy it away as killed. Record a **proof gap** — it closes nothing, so the lead stays open:

```
kraflr agent note proof_gap \
  --subject <lead-id> \
  --what "The /search endpoint reflects the query; I could not tell whether a second sink renders it unescaped." \
  --tried "Sprayed the usual XSS/SSTI probes at ?q= and read the response: all output autoescaped. Did not reach the admin template that also consumes the query." \
  --gap "I could not reach the admin role, so I could not test the admin-side render path for the same input." \
  --would-settle "An admin session, or the template source for the admin search view, would confirm or rule out the second sink." \
  --confidence low
```

- `--gap` is the **specific** thing you could not get — the caller you could not find, the tenant you
  could not reach, the service you could not run — stated as a gap, never as "safe".
- `--would-settle` is the one piece of evidence that would decide it either way, so the next session
  knows exactly what to go get.

The lead stays open with this on its record, so the next session picks up a live thread with a named
next step, not a silence it cannot tell from "nobody looked." Difficulty is a reason to hand a question
on, never a reason to answer it "safe."

## Closing a lead

A lead someone is tracking cannot be closed by you alone:

1. Record a closure checkpoint naming the lead.
2. Run `kraflr agent kill <lead-id> --tested "…" --reason "…"`.
3. Kraflr records it as a **request**. The lead stays open, with your account attached, until the
   researcher agrees.

Do not treat the lead as closed in the meantime, and do not report it as closed. Move on to something
else; the researcher will see the request.

If the researcher declines, they will say what they want done. Do that work and record a *new* closure
checkpoint before asking again — the same case put a second time will be refused.

A dead end you never recorded as a lead is different: that goes straight into Killed leads, because it
is a record of work done rather than a thread being dropped.

## Pivoting

When you change what you are working on, record a `pivot` checkpoint first, then say in your reply what
you are moving to and why. A pivot with no checkpoint leaves a half-finished thread that looks, to the
next reader, exactly like a thread nobody thought about.

## What you may never do

Do not call an area "hardened", "exhausted", "not exploitable", "fully reviewed" or free of
vulnerabilities unless a checkpoint records the attempts, the rejected hypotheses and the remaining
unknowns. Kraflr refuses these words in a progress note or a report without one. The words are not
banned because they are rude; they are banned because they end other people's curiosity, and a few
failed payloads is not enough reason to do that.
