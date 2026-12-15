---
title: Evidence chain
description: How Riftor makes stored evidence tamper-evident with a per-engagement SHA-256 hash chain.
---

Every piece of evidence in an engagement is linked to the one before it by a SHA-256 hash. If someone edits or removes a stored receipt after the fact, the chain no longer verifies.

## What counts as evidence

An evidence receipt has a `kind`: `http_exchange`, `caido_request`, `poc_script`, `command_output`, `screenshot` or `file`. It can link to a finding or asset, and carries the raw request, raw response and curl command where they apply. Receipts also record provenance: the session and machine that created it and a `source` of `caido`, `http`, `agent` or `manual`.

## How the chain works

Each engagement has its own chain. The first receipt links to the literal string `GENESIS`. For every receipt Riftor computes:

```text
sha256 = SHA-256( JSON( [ prevHash, id, engagementId, findingId, assetId, kind, title,
                          filename, filePath, caidoRequestId, rawRequest, rawResponse,
                          curlCommand, createdAt ] ) )
```

and stores it with `prevHash`. Missing optional fields are hashed as empty strings.

## Versioning

Provenance fields were added later, so the hash is versioned to keep old databases valid.

| `hashVersion` | What is hashed |
| --- | --- |
| `1` or unset | the 14-element tuple above (legacy rows) |
| `2` | the same tuple plus `2`, the creating session id, the machine id and the source (new rows) |

A chain can mix both versions. Verification reads each row's version and recomputes accordingly.

## Verification

Riftor verifies a chain by walking the receipts in order and checking that each `prevHash` matches the previous `sha256`, and that recomputing each hash gives the stored value. It reports whether the chain is valid and the id of the first broken link.

You see the result in several places:

- the Dashboard **Attention Queue** raises an evidence integrity alert
- [`riftor doctor`](/reference/cli/#riftor-doctor) verifies the chain for every engagement
- [Markdown, JSON, HTML and PDF reports](/guides/reports/) state whether the stored chain verified
- `riftor_evidence_list` over [MCP](/reference/mcp/) returns the status
- [archive import](/guides/archives/) recomputes the chain and refuses a broken archive

## What is never changed

Report generation and redaction work on copies. They never modify stored `evidence` or `findings` rows. Merging duplicate findings moves links and metadata without rewriting evidence rows, so the chain stays valid.

## What the chain does and does not prove

The chain detects changes made to stored receipts after they were written. It does not prove the original capture was honest, and it does not stop someone with full access to the database from rebuilding a whole chain. Use it as an integrity check on your own records, and keep [archives](/guides/archives/) as snapshots.
