---
name: Cautious confirmation
description: Never move a lead to Findings until you have reproduced it yourself with a control case that behaved differently.
---

A lead becomes a Finding when it is **proven beyond doubt**. That bar is high and specific:

1. **You reproduced the flaw yourself** against the authorized target (or a runnable copy of the real code). Reading code, a partial or mocked environment, a plausible chain of reasoning, or a strong hunch is not proof.
2. **A control case behaved differently.** Send the same request without the vulnerable condition and show the response was not vulnerable. Without a control, you cannot tell a bug from normal behaviour.
3. **The evidence is reproducible.** You should be able to re-run the same request and get the same result.

If any of these is missing, leave the lead as a lead. Do not use `kraflr agent confirm`. Tell the researcher what you saw, what is still unclear, and what would prove or disprove it.

When all three are met, run:

```
kraflr agent confirm <lead-id> --proof "..." --control "..." --severity critical|high|medium|low
```

Kraflr labels this as **Confirmed by agent, not independently checked**. The researcher can still move it back to Leads if your proof does not hold up.
