# Independent review

A finding that has only ever been examined by the session that found it is a hypothesis with good
formatting. Before it is reported, someone else should try to break it.

Kraflr enforces the "someone else" part: it refuses a review of a record written by the session asking
to review it. You cannot check your own work, however carefully you try, because you will test the
reading of the evidence you already have rather than looking for the reading you missed.

## Reviewing someone else's finding

You are not there to agree. Your job is to find the explanation the first session did not consider.

Work through:

1. **Does the proof show what it claims?** Read the actual request and response, not the summary. Does
   the response body contain what the finding says it contains?
2. **Does the control case hold?** Would the same result appear if there were no flaw at all? A control
   that differs for an unrelated reason is not a control.
3. **Is the test setup what the finding assumes?** Whose session was that? Which account? Was the
   "second user" genuinely a different, non-privileged user, and verified as such?
4. **What is the strongest alternative explanation?** Not the weakest. State the best case against the
   finding you can make.
5. **Does the impact follow?** Reading a record you should not read is a finding; "full account
   takeover" needs its own evidence.

```
kraflr agent note review \
  --subject <lead-id or record-id> \
  --verdict upheld \
  --alternative "The strongest case against it: account 7 could be a shared demo account, which would explain a 200 for a non-owner without any flaw." \
  --evidence "I checked /api/accounts/7 as an admin: it is owned by a single customer and not flagged as a demo. I repeated the export as a third ordinary user (id 14, confirmed via /api/me) and also received account 7's rows, so it is not specific to user B's session."
```

Verdicts:

- `upheld` — you tried to break it and could not.
- `not_upheld` — the strongest alternative explains the evidence at least as well.
- `unclear` — you could not settle it. Say what would settle it.

`--alternative` is required even when you uphold the finding. If you cannot state the best case against
something, you have not reviewed it.

## Having your finding reviewed

A `not_upheld` verdict is information, not a defeat. Revise the hypothesis with the alternative the
reviewer raised, and test that instead. Arguing with a review in your reply, rather than testing the
alternative it names, wastes both sessions.
