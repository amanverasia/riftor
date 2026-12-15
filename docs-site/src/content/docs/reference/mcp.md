---
title: MCP server
description: The /mcp endpoint, its tools and how to call it.
---

Riftor exposes a Model Context Protocol server so external tools (T3 Code, Claude Code, Codex, or a standalone `omp`) can read and drive engagements.

## Endpoint

```text
POST /mcp
Authorization: Bearer <token>
Content-Type: application/json
```

It speaks JSON-RPC 2.0 over Streamable HTTP and answers `initialize`, `tools/list` and `tools/call`. The `notifications/initialized` notification gets an empty `204`.

Use the master token or an access token that is not pinned to an engagement. Engagement-pinned access tokens get `403` on `/mcp`. A `viewer` token cannot `POST`, so it cannot use `/mcp` either. The tools take an `engagementId`, so they work across engagements.

```sh
curl -s http://127.0.0.1:4777/mcp \
  -H "Authorization: Bearer $RIFTOR_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Tool failures come back as a normal result with `isError: true` and the message in `content`. A wrong argument is named there, and nothing is saved.

## Tools

| Tool | Required arguments | What it does |
| --- | --- | --- |
| `riftor_list_engagements` | none | List engagements. |
| `riftor_scope_check` | `engagementId`, `host` | Check a host, IP or URL against the engagement's scope. |
| `riftor_asset_bulk_add` | `engagementId`, `items` (each with `kind`, `value`, optional `parentValue`) | Add or merge assets into the Asset Graph. |
| `riftor_finding_add` | `engagementId`, `title` | Log a finding. Also takes `severity`, `description`, `endpoint`, `impact`, `remediation`. |
| `riftor_finding_list` | `engagementId` | List findings. Filter with `reviewState` or `severity`. |
| `riftor_evidence_list` | `engagementId` | List evidence receipts with chain verification status, without what they captured. Optional `findingId`. |
| `riftor_evidence_get` | `engagementId`, `evidenceId` | Read one receipt with its captured request, response and cURL command. |
| `riftor_evidence_add` | `engagementId`, `kind`, `title` | Record a receipt in the evidence chain. Also takes `findingId`, `rawRequest`, `rawResponse`, `curlCommand`. |
| `riftor_sessions_list` | `engagementId` | List sessions, optionally filtered by `status`. |
| `riftor_session_messages` | `sessionId` | Read recent transcript messages. Optional `limit` (40 by default, 200 at most). For older ones, pass the lowest `seq` you have as `before`. |
| `riftor_report_export` | `engagementId` | Generate a report. `format` is `markdown`, `hackerone`, `json`, `sarif`, `html` or `pdf` (base64). Optional `reviewFilter`. Always redacted. |
| `riftor_list_machines` | none | List machines and capabilities. |
| `riftor_delegate` | `engagementId`, `role`, `task` | Start a session on a machine. Optional `machineId` and `title`. |

`tools/list` has the allowed values of every `kind`, `severity`, `role` and `reviewState`.

## MCP tools versus agent tools

These are the tools for **outside** callers of `/mcp`. They are different from the [agent tools](/reference/agent-tools/) that the [extension](/guides/runtimes/#the-extension) gives to agents running inside a session. The extension talks to the control plane through `/api/agent/*` and engagement routes using a session token.
