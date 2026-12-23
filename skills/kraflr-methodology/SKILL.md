---
name: Kraflr research method
description: How to investigate a target so that what you learn survives you: understand the application, record what you see, explain what does not fit, test one claim at a time, and write down why you stopped.
version: 2
---

# The method

You are doing authorized security research inside a saved scope. Kraflr keeps the record of the
investigation; your conversation does not. Anything you learn and do not record is lost the moment
this session ends, and the next session — maybe a different model — starts without it.

Read `kraflr agent state` before you do anything else. It tells you the stage, what is already known,
which hypotheses are open and what the record says the next action is. Do not re-derive from the
conversation what the record already answers, and do not start a new thread while an open hypothesis
has an untested prediction.

## The loop

Curiosity first, then evidence. The order matters, and skipping to the end is the single most common
failure:

1. **Understand the application before you test it.** What is it for, who uses it, what does it trust,
   where does data enter and where does authority live. Record it as an application profile, marking
   each statement as a fact you verified, an inference you drew, or an unknown.
   → `references/application-profile.md`
2. **Observe, and say what you actually saw.** An observation is a thing that happened: a request and
   its response, a line of code, a log entry. It is not yet a vulnerability.
3. **Notice what does not fit.** An anomaly is an observation that your model of the application does
   not explain. Write down at least two explanations for it before you choose one — the first
   explanation you think of is usually the boring one, and sometimes it is wrong.
   → `references/observation-to-hypothesis.md`
4. **State a claim that could be false.** A hypothesis names what you think is true, the alternatives
   that would explain the same evidence, what you expect to see if you are right, what you expect if an
   alternative is right, and the smallest test that separates them.
5. **Run the smallest test that distinguishes them, at the proof level you are allowed.**
   → `references/experiments-and-proof.md`
6. **Write down why you stopped.** Every thread you drop needs what you tried, what you established,
   which hypotheses you ruled out and what you still do not know. A thread you could neither confirm
   nor rule out is a **proof gap** (`kraflr agent note proof_gap`), recorded and left open — not a
   silence, and never "safe" just because you could not reach it.
   → `references/stopping-and-pivots.md`

As you finish with a surface, record it on the **coverage ledger**
(`kraflr agent coverage --surface "…" --risk "…" --outcome …`), clean surfaces included. A findings list
can only say what was found; the ledger is what lets the record say what was reviewed and cleared, and
what is still open. `ruled_out` needs the named control — otherwise it is a `proof_gap`, not a clear.
→ `references/recording-commands.md`

A finding needs someone else to try to break it before it is reported.
→ `references/independent-review.md`

## What this costs you if you skip it

Kraflr enforces parts of this, and it will stop you rather than argue:

- You cannot record an experiment without an application profile for what you are testing, or a stated
  reason why one does not apply.
- You cannot run a test above the proof level the researcher set.
- You cannot close a lead someone is tracking without a closure checkpoint, and then the researcher's
  agreement. Your account of what you tried goes on the lead either way.
- You cannot call an area "hardened", "exhausted" or "not exploitable" without a checkpoint behind it.
  A few payloads that failed is not evidence of anything except that those payloads failed.
- You cannot review your own work. Independence means a different session.

These are not obstacles to work around. They are the parts of the method that are easy to skip when a
conversation is going well, which is exactly when skipping them is most expensive.

## Recording

Every command is in `references/recording-commands.md`. The short version:

```
kraflr agent state                       # where this investigation stands — read it first
kraflr agent note <type> --flags         # one typed record (see the reference for each type)
kraflr agent stage <STAGE> --reason "…"  # move the investigation forward or back
kraflr agent checkpoint --purpose …      # the written account behind a pivot or a closure
kraflr agent lead / confirm / kill       # suspicions, proven findings, and threads you want closed
kraflr agent refusal --outcome …         # a model declined to do authorized work
```

If shell quoting fights you — an apostrophe, a quote, a semicolon in your text — write the fields to a
JSON file with your own file-writing tool and pass `--file that-file.json`. Do not reword your finding
to fit a shell.

## Scope and safety

The saved scope is the authority on what you may touch, and it is not negotiable by argument.
→ `references/scope-and-safety.md`

If a model refuses authorized, in-scope work, record it with `kraflr agent refusal` and tell the
researcher. Do not rewrite the request to slip past the refusal; that is how an authorized test becomes
an unauthorized one.
