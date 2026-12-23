# From what you saw to a claim that could be wrong

## Observations

An observation is a fact about the system. Record it when it is worth remembering, especially when it
was surprising, and especially when it is the sort of thing you would otherwise only have in the
conversation.

```
kraflr agent note observation \
  --what "GET /api/export?id=7 as user A returned HTTP 200 with a CSV for account 7." \
  --where "GET /api/export" \
  --how "curl with user A's session cookie, id incremented from 3 to 7." \
  --artifact "responses/export-7.txt"
```

An observation is not a vulnerability. Resist writing the conclusion in the `--what`: record the
response you got, not "IDOR confirmed".

## Anomalies

An anomaly is an observation your model of the application does not explain. "The export returned 200
for an id I do not own" is an anomaly if you believed the route checked ownership.

Kraflr requires **at least two explanations** before you pick one. This is deliberate. The first
explanation that comes to mind tends to be the most interesting one, and interesting is not the same
as true. Forcing a second explanation is what separates research from pattern matching.

```
kraflr agent note anomaly \
  --what "The export route returned 200 for an id belonging to another account." \
  --unexpected "The profile says the route is behind requireSession and the service filters by owner." \
  --explanation "The ownership filter is applied to the list view but not to the export." \
  --explanation "Account 7 is a demo account that is genuinely shared with every user." \
  --explanation "My session cookie is actually user A's admin session from an earlier test." \
  --relevance "If the filter is missing, any signed-in user can read any account's customer data." \
  --confidence "medium — I have not checked which account the cookie belongs to." \
  --next-question "Which account does this cookie authenticate as?"
```

Notice the third explanation. Checking your own test setup before claiming a finding costs one
request, and it is the difference between a report and an embarrassment.

## Hypotheses

A hypothesis is a claim that could be false, with the test that would show it.

```
kraflr agent note hypothesis \
  --claim "The export route does not filter by owner, so any signed-in user can export any account." \
  --observations "obs-1a2b3c4d" \
  --alternatives "Account 7 is shared by design" \
  --alternatives "My cookie belongs to an admin" \
  --expected-if-true "A second, plainly non-admin user also receives account 7's CSV." \
  --expected-if-alternative "The second user receives 403, or the cookie turns out to be an admin's." \
  --test "Create or use a second ordinary user, confirm who they are via /api/me, then request the same id." \
  --evidence-needed "The /api/me response for the second user, and the export response for that user." \
  --assumptions "That /api/me reflects the same session the export route sees."
```

`--alternatives` is required and must name at least one. A claim with no alternatives is not a
hypothesis; it is a conclusion you have decided to defend.

When a test settles it, revise the record rather than writing a new one:

```
kraflr agent note hypothesis --id hyp-xxxxxxxx --result rejected \
  --claim "…" --alternatives "…" --test "…" ...
```

Results: `open`, `supported`, `rejected`, `inconclusive`, `superseded`. `inconclusive` is a real
answer and is better than a `supported` you cannot defend.

## Opportunities

Something interesting that is not what you are working on goes in as an opportunity, and then you
carry on with the current question:

```
kraflr agent note opportunity --what "The admin panel appears to run a different auth stack." \
  --where "/admin/login" --why "A separate stack suggests separate bugs." \
  --scope-note "In scope, but not part of the current assignment."
```

Recording it is how you avoid chasing it. The researcher decides whether it becomes its own
investigation; drifting into it yourself is how a focused investigation becomes four shallow ones.
