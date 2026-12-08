---
title: Webhooks and notifications
description: Send out-of-band alerts to Slack, Discord, ntfy or any JSON endpoint.
---

Webhooks let you hear about things when Mission Control is not open on your screen.

## Events

| Event | Fires when |
| --- | --- |
| `approval.created` | A session is waiting for an [approval](/guides/scope-and-approvals/). |
| `finding.critical_high` | A `critical` or `high` severity finding is logged. |
| `machine.offline` | A worker machine goes offline. |
| `budget.exceeded` | An engagement reaches its [budget](/guides/budgets/) limit. |

All four are enabled by default. You can narrow the list in **Settings**.

## Configure

In **Settings**, set a webhook URL, choose events and optionally a cooldown. Or set the URL with the `RIFTOR_WEBHOOK_URL` environment variable. Settings are stored in `~/.riftor/secrets.json`. Configuring webhooks needs an `admin` token, and the API never returns the URL itself, only whether one is configured.

Use **Send Test Alert** in Settings to confirm delivery. A test alert ignores the event list and the cooldown.

### Cooldown

A cooldown of N seconds suppresses repeats of the same event for the same engagement within N seconds. The default is 0 (no suppression).

### Per-engagement routing

Each engagement can override the global webhook with its own URL, event list and cooldown, so one team's alerts can go to a different channel. Unset fields fall back to the global values.

## Payload formats

Riftor picks the format from the URL:

- **Slack** (`hooks.slack.com`): a message with a section block.
- **Discord** (`discord.com`, `discordapp.com`, or a `/api/webhooks/` path): an embed colored by severity.
- **ntfy** (`ntfy.sh`): the JSON alert plus `Title` and `Priority` headers.
- **Anything else**: the raw JSON alert.

The generic alert looks like this:

```json
{
  "event": "approval.created",
  "severity": "warning",
  "title": "...",
  "message": "...",
  "engagementId": "eng_...",
  "engagementName": "...",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "details": {}
}
```

`severity` is `info`, `warning` or `critical`. Deliveries time out after 5 seconds and a failed delivery never blocks Riftor.
