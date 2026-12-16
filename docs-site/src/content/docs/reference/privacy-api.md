---
title: Privacy settings API
description: Read the effective usage-data preference, preview a payload locally, or opt out for an installation.
---

These JSON endpoints use the [REST access rules](/reference/access-rbac/).
The preference applies to the whole installation. Only an administrator
without an engagement restriction can change it.

| Request | Response |
| --- | --- |
| `GET /api/settings/telemetry` | An object with a `status` field, described below. |
| `GET /api/settings/telemetry/preview` | `status`, `heartbeat`, `intervalSec`, `rollupPending` and `rollup`. Builds a local preview without sending it. |
| `PUT /api/settings/telemetry` | The updated `status` inside the same wrapper as the first request. |

## Read a status

`enabled` is the saved preference. **`active` is whether sending is actually
enabled.** `reason` explains the difference:

| `reason` | Meaning |
| --- | --- |
| `enabled` | The release build can send usage data. |
| `disabled_by_setting` | An administrator opted out. |
| `disabled_by_env` | The variable named in `envVar` forces sending off. |
| `not_release_build` | Sending is disabled for this build. |
| `settings_unreadable` | The settings could not be read, so sending is off. |

The other fields are `endpoint` (collector address) and `noticeAcknowledged`
(whether the notice has been dismissed).

## Read a preview

`rollup` is a daily summary. If `rollupPending` is `true`, it's the next one in
the queue. Otherwise no summary is in the queue, and `rollup` is an example with
the counts of the last complete UTC day. `intervalSec` is the default time
between heartbeats. The collector can ask for a longer one.

The preview contains a rotating installation identifier; avoid posting it publicly.

## Opt out

Send the following JSON body with the `PUT` request:

```json
{ "enabled": false }
```

`enabled` must be a boolean when provided. The optional `acknowledgeNotice`
field acknowledges the notice when set to `true`. Acknowledging the notice
alone does not change the opt-out setting.

To opt back in, send `{ "enabled": true }`. Days on which usage data was off
[are never sent](/reference/telemetry/#turn-it-back-on).

A non-boolean `enabled` returns `400`. For `401` and `403`, see
[Access and privacy troubleshooting](/guides/access-troubleshooting/).
For the local CLI and environment overrides, see [Telemetry and opt-out](/reference/telemetry/).
