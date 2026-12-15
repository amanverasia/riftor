---
title: Access and privacy troubleshooting
description: Interpret access errors, preserve damaged settings, and check whether telemetry is active.
---

## “Unauthorized (401)” or “Forbidden” (403)

**401** means the request has no accepted identity. A link may be outdated,
expired or revoked. Ask the person who issued it to check its status. Never
send the link itself in a support ticket.

**403** means the identity is recognized but the action is outside its
permissions. For example, a viewer cannot request an unredacted report, and
an administrator restricted to one engagement cannot change an installation's
telemetry preference. Check the [role and engagement restrictions](/reference/access-rbac/).
Retrying the same request does not change those permissions.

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

## Usage data shows “off” even though the preference is on

`riftor telemetry status` distinguishes the saved setting from the effective
state. A privacy environment variable, a source build or an unreadable settings
file can prevent sending. A local preview shows the payload format even when
sending is disabled; viewing it does not send a message.

See [Telemetry and opt-out](/reference/telemetry/) for the precedence rules.
If you suspect an unintended disclosure, use the
[private reporting form](https://github.com/amanverasia/riftor/security/advisories/new).
