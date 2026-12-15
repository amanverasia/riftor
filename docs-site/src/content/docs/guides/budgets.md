---
title: Budgets
description: Cap engagement spend and pause sessions for an operator decision when it is reached.
---

An engagement can carry a spend limit in US dollars. Riftor adds up the cost reported by every session in the engagement and compares it with the limit before each new turn.

## Set a budget

The budget is the `budgetUsd` field on the engagement. Set it with the REST API when you create or update an engagement:

```text
POST  /api/engagements        { "name": "...", "scope": { ... }, "budgetUsd": 25 }
PATCH /api/engagements/<id>   { "budgetUsd": 50 }
```

Send `"budgetUsd": null` in a `PATCH` to remove it. A missing or zero budget means no limit. The CLI has no budget flag.

## What happens at the limit

When total spend reaches the budget, Riftor does not send the next prompt. Instead:

1. The session moves to `blocked` with the status "Engagement budget exceeded".
2. A `budget_limit` [approval](/guides/scope-and-approvals/) is created. It shows spend against the budget and the prompt that was waiting.
3. Approve it to allow **one** more turn for that session. After that turn, the next prompt is paused again. Deny it to keep the session paused.
4. If you have a [webhook](/guides/webhooks/) with the `budget.exceeded` event, it fires.

A newer prompt supersedes an older pending budget approval for the same session.

## Where you see spend

The Attention Queue shows spend and the limit when reported costs reach 80% of the budget, and flags the limit at 100%. The Dashboard has no separate spend meter. Spend per session is the `costUsd` the agent runtime reports.
