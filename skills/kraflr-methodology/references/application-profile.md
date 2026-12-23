# Understanding the application before testing it

Most wasted research is a competent test of something the researcher did not understand. A payload
list applied to an endpoint whose purpose you cannot state is guesswork with good tooling.

Before you test a component, you should be able to answer, in your own words:

- **What is it for?** What does a legitimate user accomplish with it?
- **Who uses it?** Anonymous visitors, signed-in users, staff, other services?
- **What does it trust?** Which inputs does it treat as already checked, and who checked them?
- **Where does authority live?** What decides that this caller may do this thing to this object, and
  where in the flow does that decision happen relative to the work?
- **Where does data enter and leave?** Entry points, integrations, background jobs, exports.

## Recording it

```
kraflr agent note application_profile \
  --component "Report export" \
  --purpose "Lets a signed-in user download a CSV of their own saved reports." \
  --entry-points "GET /api/export?id=, the Export button on /reports" \
  --auth "Session cookie; the route is behind the signed-in middleware." \
  --roles "user, admin" \
  --data "Report rows, which include customer email addresses." \
  --integrations "Writes to S3 and emails a link through the notification service." \
  --fact "The route is registered behind requireSession (routes/api.py:84)." \
  --inference "The ownership check probably runs in the service layer, not the route." \
  --unknown "Whether an admin token bypasses the ownership check."
```

Repeat `--fact`, `--inference` and `--unknown` as many times as you need; each one becomes its own
statement.

## Facts, inferences and unknowns

This distinction is the whole point of the record, and collapsing it is how investigations go wrong.

- A **fact** is something you verified, with where you verified it. "The handler calls
  `current_user.reports` (app/exports.py:31)."
- An **inference** is something you concluded but did not check. "The ownership check is probably
  enforced by that relation." Perfectly useful — as long as it is labelled, so the next session knows
  it is load-bearing and untested.
- An **unknown** is a question you could not answer. Writing it down is not an admission of failure; an
  unknown someone else can pick up is worth more than a confident guess.

When you later verify an inference, revise the record rather than writing a new one:
`kraflr agent note application_profile --id prof-xxxxxxxx --fact "…"`. The old version is kept.

## When a profile does not apply

Sometimes there is nothing to profile — you are testing infrastructure behaviour, or the researcher
handed you a single endpoint out of context. Say so explicitly rather than inventing a profile:
`--profile-not-applicable "Single endpoint given with no surrounding application; scope is this route only."`
