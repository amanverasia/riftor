---
title: Access and privacy troubleshooting
description: Interpret access errors, preserve damaged settings, and check whether telemetry is active.
---

For startup, connection, agent, node and browser problems, see
[Troubleshooting](/guides/troubleshooting/).

## “Unauthorized (401)” or “Forbidden” (403)

**401** means the request has no accepted identity. A link may be outdated,
expired or revoked. Ask the person who issued it to check its status. Never
send the link itself in a support ticket.

**403** means the identity is recognized but the action is outside its
permissions. For example, a viewer cannot request an unredacted report, and
an administrator restricted to one engagement cannot change an installation's
telemetry preference. Check the [role and engagement restrictions](/reference/access-rbac/).
Retrying the same request does not change those permissions.

## “Your sign-in changed in another tab”

The browser's saved identity has changed. The previous workspace is hidden so
its contents do not carry over. Reload to use the current sign-in. If the
change was unexpected, check with your administrator before continuing.

## “Internal server error” (500)

For an unexpected HTTP 500, the API returns a `requestId` in the JSON body
and the same value in the `X-Request-Id` response header. Share that ID and
the approximate time with the administrator instead of copying the request,
headers or response into a ticket. The server records the ID, method, status
and source locations without the exception message or raw request. See
[Monitoring and logs](/guides/monitoring/#trace-one-request).

## “Riftor cannot read … config.json”

Look for **“NO new auth token was generated”** and the backup path in the
message. Keep both copies private. Before changing anything, check that the
file is valid JSON and contains a nonempty `authToken` string. Restore a known
good copy if one is available.

Replacing the master token invalidates links that used that token. It does
**not** revoke access tokens issued separately. If access needs to be
withdrawn, revoke those tokens individually.

## “The stored credentials were NOT loaded”

This warning about `secrets.json` means the original settings could not be
read. The `.corrupt-…` backup may still contain private values. Keep it out
of screenshots, issue reports and source control. Restore a known good copy
before saving other settings. See [Configuration files](/reference/configuration/).

## “Usage data status unavailable”

Mission Control could not read the preference. The switch stays hidden until
the status is known. Choose **Retry** in **Settings → Usage data** to check
again. Retrying does not change the preference or confirm an opt-out.

## Usage data shows “off” even though the preference is on

`riftor telemetry status` distinguishes the saved setting from the effective
state. A privacy environment variable, a source build or an unreadable settings
file can prevent sending. A local preview shows the payload format even when
sending is disabled; viewing it does not send a message.

See [Telemetry and opt-out](/reference/telemetry/) for the precedence rules.
If you suspect an unintended disclosure, use the
[private reporting form](https://github.com/amanverasia/riftor/security/advisories/new).
