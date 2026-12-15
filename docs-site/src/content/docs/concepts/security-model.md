---
title: Security model
description: Which data Riftor protects, where access decisions happen, and the limits of redaction and evidence integrity.
---

The control plane holds the local database, settings and access decisions.
Someone with direct access to the data directory can read information that
would be hidden from a read-only user in the web UI. Protect backups and exported
files as carefully as the live installation.

## Who can see or change data?

| Identity | Boundary |
| --- | --- |
| Master token | Full administrative access across the installation. |
| Access token | Its role limits permitted actions. An engagement pin further limits the data it can reach. |
| Viewer | Read-only access with sensitive fields redacted. Cannot request unredacted reports. |
| Node token | Identifies a machine, not an interactive user or administrator. |
| Session token | Limited to its assigned engagement. Cannot approve its own findings. |

The server checks permissions even when the UI hides a control. An engagement
pin does not grant install-wide privileges. Replacing a master token does not
revoke separately issued access tokens. See [Access and RBAC](/reference/access-rbac/)
for expiration and revocation.

## What is trusted?

An engagement's scope records the agreed boundaries. Exclusions take priority.
The approval bridge pauses actions that require a human decision. An approval
records the decision; it does not establish legal authorization or validate
the information on which the decision was based.

External content is untrusted. Nonce-bearing delimiters mark the boundaries
of returned data so that it can be distinguished from instructions. This
framing cannot establish that the content is accurate or harmless.

## What do reports prove?

The [evidence chain](/concepts/evidence-chain/) checks stored receipts for
changes relative to their recorded hashes. A successful check says nothing
about whether the original capture was correct. Someone who controls the
database could rewrite both the records and the hashes.

[Report redaction](/guides/reports/#redaction) replaces recognized sensitive
values in an exported copy. It does not remove the originals from storage or
guarantee that arbitrary text, images or attachments are safe to share. Review
the final file before distributing it.

## Privacy and reporting

The [configuration reference](/reference/configuration/) lists sensitive
files. [Telemetry and opt-out](/reference/telemetry/) explains usage data
and how to inspect or disable it.

Report a suspected disclosure through the
[private reporting form](https://github.com/amanverasia/riftor/security/advisories/new).
Use synthetic examples rather than real credentials, data directories or reports.
