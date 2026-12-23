# Every command, and what it is for

Run these with your shell tool. They talk to Kraflr over this session's own socket; they never reach
the target and they are not probes.

## Reading the state

```
kraflr agent state                 # stage, proof level, profile, open anomalies and hypotheses, leads, next action
kraflr agent state --full          # the same as a Markdown pack you can read in full
kraflr agent resume                # the compiled handoff, for picking up cold or handing to another model
kraflr agent context               # the scope, the brief, the attack-surface map, the state and the live team
kraflr agent note help             # the fields each record type needs
```

Read `state` before your first action in a session and after any gap. It is compiled from the records,
so it is what is actually known, not what was said.

## Recording the method

```
kraflr agent note application_profile --component "…" --purpose "…" [--entry-points --auth --roles --data --integrations --fact --inference --unknown]
kraflr agent note observation       --what "…" --where "…" --how "…" [--artifact]
kraflr agent note anomaly           --what "…" --unexpected "…" --explanation "…" --explanation "…" --relevance "…" --confidence "…" --next-question "…" [--observation --status]
kraflr agent note opportunity       --what "…" --where "…" --why "…" [--scope-note]
kraflr agent note hypothesis        --claim "…" --observations "…" --alternatives "…" --expected-if-true "…" --expected-if-alternative "…" --test "…" --evidence-needed "…" [--assumptions --result]
kraflr agent note experiment        --hypothesis hyp-… --action "…" --proof-level N --result "…" [--artifact --profile-not-applicable]
kraflr agent note checkpoint        --purpose pivot|closure|pause|stage --investigated "…" --verified "…" --rejected "…" --unknown "…" --reason "…" --stop-reason … [--lead --stage]
kraflr agent note review            --subject … --verdict upheld|not_upheld|unclear --alternative "…" --evidence "…"
kraflr agent note proof_gap         --what "…" --tried "…" --gap "…" --would-settle "…" [--subject <lead-or-record-id> --confidence low|medium|high]
```

`proof_gap` is the honest middle, for a candidate you could neither confirm nor rule out. It closes
nothing — the lead stays open — so record it instead of going quiet. `--gap` is the *specific* thing you
could not get (a tenant you could not reach, a caller you could not find, a service you could not run),
stated as a gap and never as "safe"; `--would-settle` is the one piece of evidence that would decide it.

`kraflr agent checkpoint …` is short for `kraflr agent note checkpoint …`.

Repeat `--fact`, `--inference`, `--unknown`, `--explanation`, `--alternatives`, `--observations` and
`--assumptions` to add more than one; each repetition is its own entry.

Revise a record instead of duplicating it: add `--id <record-id>` with the full set of fields. The
previous version is kept, so the history of what you believed stays readable.

### A plain progress note

`kraflr agent note "some text"` — with no record type — is still a short progress note for the
researcher, exactly as before. The first word decides which it is.

## Leads and findings

```
kraflr agent lead --title "…" --path "…" --plain "…" --why "…" --hypothesis "…" --attack "…" --impact "…"
kraflr agent confirm <lead-id> --proof "…" --control "…" --severity critical|high|medium|low
kraflr agent kill <lead-id> --tested "…" --reason "…"          # a closure request; needs a checkpoint first
kraflr agent kill --title "…" --path "…" --tested "…" --reason "…"   # a dead end that was never a lead
```

## Coverage ledger

```
kraflr agent coverage --surface "POST /settings" --risk "access control" --outcome ruled_out --evidence "…"
kraflr agent coverage                               # read the ledger for this scope
kraflr agent coverage --outcome needs_follow_up     # read one outcome
```

One row per surface × risk area, clean ones included, so the record can say what was **reviewed and
cleared** — not only what was found — and so the next session sees what is still open. Re-assessing the
same surface and risk moves its one row (a new version), never a duplicate. Outcomes:

- `ruled_out` — safe, with the **named control**: "safe because `<control>` at `<location>` runs before
  `<sink>` on every reachable path." If you cannot name it, it is not ruled out.
- `proof_gap` — you looked and could neither confirm nor rule out. The honest middle; stays open.
- `needs_follow_up` — partly covered, more to do. Stays open.
- `confirmed` — found exploitable; put the lead id in `--evidence`.
- `not_applicable` — the surface does not apply or is out of scope.

`needs_follow_up` and `proof_gap` are the open outcomes: the compiled state and the report both surface
them until they are resolved.

## Stage

```
kraflr agent stage SCOPE|APP_INTEL|OBSERVE|HYPOTHESIS|INVESTIGATE|VALIDATE|REPORT|PAUSED|BLOCKED --reason "…"
```

Moving back a stage is normal and expected when the evidence does not hold. `COMPLETED`,
`INCONCLUSIVE` and `ARCHIVED` belong to the researcher; you can ask for one with
`--purpose stage` on a checkpoint, and then tell them it is waiting.

## The map, the team, and reports

```
kraflr agent map                                    # read the saved attack-surface map
kraflr agent map --file map.md --append             # add to it
kraflr agent team / inbox / ask <who> "…" / send <who> "…"
kraflr agent record --file report.json              # the structured report for an assignment
kraflr agent refusal --outcome hard_refusal|mid_run_cancel|degraded_answer|warning_only --task "…" [--detail]
```

## When the shell gets in the way

Quotes, apostrophes and semicolons in your text can break a command before Kraflr sees any of it. Write
the fields as a flat JSON object with your own file-writing tool and pass the file:

```json
{ "what": "The export returned 200 for someone else's id", "unexpected": "…", "explanation": "…" }
```

```
kraflr agent note anomaly --file anomaly.json
```

Inline flags after `--file` override the same field from the file. Never reword your evidence to make
a shell happy.
