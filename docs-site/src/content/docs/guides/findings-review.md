---
title: Findings review
description: Triage agent findings with a human review state, compare evidence, and merge duplicates.
---

Agents log findings, but a person decides which ones are real. Riftor keeps that decision separate from the finding's remediation status.

## Two independent fields

| Field | Values | Who sets it |
| --- | --- | --- |
| `reviewState` | `needs_review`, `approved`, `rejected`, `needs_more_evidence` | a human reviewer |
| `status` (remediation) | `open`, `confirmed`, `duplicate`, `wontfix`, `fixed`, `accepted` | whoever works the finding |

Findings logged by an agent always start as `needs_review`, and the server enforces this. Findings you add manually as an operator or admin start as `approved`.

Session tokens, which agents use, cannot make review decisions. If an agent edits the content of a finding that was already `approved`, the finding goes back into review.

## The review queue

The **Findings** view is a searchable queue. Each finding links to its evidence receipts, and a side-by-side panel lets you compare two receipts, for example a baseline response against a payload response. Select **Show contents** on any other receipt to see what it captured. Record a decision with an optional rationale. Riftor stores who decided and when.

New `needs_review` findings also appear in the Dashboard **Attention Queue**, and you can be alerted by webhook when a `critical` or `high` finding is logged. See [Webhooks](/guides/webhooks/).

## Duplicates and merging

Riftor scores active findings and groups likely duplicates by normalized endpoint and other signals. Review the groups in the Findings view, or fetch them from `GET /api/engagements/<id>/findings/duplicates`.

Merging a duplicate into a canonical finding (`POST /api/engagements/<id>/findings/<canonicalId>/merge` with a `duplicateId`) moves the supporting receipts and metadata across in a transaction. It does not rewrite the evidence rows, so the [SHA-256 chain](/concepts/evidence-chain/) stays valid. The duplicate is not deleted: it is marked `duplicate` and `rejected`, with the reviewer and a rationale recorded. Merging needs an operator or admin token.

## Roles

Operators and admins can review. Viewers see the queue read-only. See [Access and RBAC](/reference/access-rbac/).

## From review to report

Reports include non-rejected findings by default, each with a visible review-state badge. Turn on **Approved only** when you want just the findings a reviewer signed off on. See [Reports and redaction](/guides/reports/).
