---
title: Access and RBAC
description: The master token, access tokens with admin, operator and viewer roles, and session tokens.
---

Every API, WebSocket and MCP request needs a token, except `GET /api/health` and the static Web UI files. REST routes (`/api/*`, `/mcp`) accept the token **only** as an `Authorization: Bearer <token>` header — `?token=` query parameters are rejected there so tokens stay out of logs and browser history. For WebSocket upgrades the web UI still uses `?token=` (browsers cannot set an `Authorization` header on a WebSocket handshake), a `#token=` link can sign the web UI in, and node daemons should send the join token in the handshake `Authorization` header (the legacy `?token=` form is still accepted on `/ws/node` so older deployed daemons keep connecting). Requests with no valid token get `401`.

The web UI asks for confirmation before a link replaces a different stored token.
Cancelling keeps the previous identity. In either case the UI removes the token
from the URL while retaining other navigation parameters. For access errors,
see [Access and privacy troubleshooting](/guides/access-troubleshooting/).

Mission Control signs out on HTTP `401` or when the server closes the live
connection because the token expired or was revoked. When a browser hides a
failed connection's status, the UI checks the current identity before discarding
the token. HTTP `403` is a permission decision and does not sign you out.

The UI sends no referring URL with subresource requests. Pages with a `token`
query parameter, API JSON and report downloads use `Cache-Control: no-store`.
This does not erase a URL already recorded by a proxy or remove a file you
deliberately downloaded.

## Token types

| Token | Created by | Power |
| --- | --- | --- |
| **Master operator token** | `riftor start`, stored in `~/.riftor/config.json` | Full `admin`, unscoped. |
| **Access token** | `riftor share create` or **Tailscale & Access** | The role you choose, optionally pinned to one engagement and set to expire. |
| **Node join token** (`rfn_...`) | `riftor node token create` | Lets a machine run `riftor node join`. Does not call the API. |
| **Session token** | Created automatically per session | Scoped to one session. See [below](#session-tokens). |

Only a SHA-256 digest of each access and node token is stored. The raw token is shown once, when you create it. Tokens can be revoked at any time. Revoking an access token closes its open Mission Control WebSockets. An expired token stops receiving broadcasts immediately. Idle connections close on the next expiry check, which runs every 15 seconds.

Resolving an approval that has already been decided or expired returns HTTP `409 Conflict` and preserves the recorded decision.

## Roles

| Role | Can do |
| --- | --- |
| `admin` | Everything when unscoped, including managing tokens, nodes, machines, secrets, integrations and the install-wide telemetry setting. An engagement-pinned `admin` is limited to its engagement (see [below](#admin-only-endpoints)). |
| `operator` | Run engagements: create engagements, start and prompt sessions, resolve approvals, review findings, merge duplicates and export reports, including unredacted ones. Cannot manage tokens, nodes, machines or secrets. |
| `viewer` | Strictly read-only. `GET` requests and `POST /api/engagements/<id>/scope/check` only. |

A `viewer` gets HTTP `403` on every mutation, on Burp tool calls, and on unredacted report requests (`?redacted=false`). In the web UI, mutating controls are hidden and a `Viewer · read-only` indicator is shown.

### Viewer redaction of raw engagement data

Viewers never receive raw captured credentials, even on read endpoints. For `viewer` principals the server projects responses and WebSocket broadcasts through the same deterministic report redactor used for report exports (`[REDACTED_BEARER_1]`, `[REDACTED_COOKIE_1]`, `[REDACTED_LOCAL_PATH_1]`, …), consistently within a single response. Values are recognised both by content and by object key (for example `toolInput: { "password": "..." }` or an `Authorization` header object), as described in [Reports and redaction](/guides/reports/#redaction). This covers:

- evidence, including the `rawRequest`, `rawResponse` and `curlCommand` of [receipts requested by ID](/reference/rest-api/#evidence);
- engagement reads whose text can embed the same secrets (findings, notes, methodology notes, activity entries, assets, exploration);
- session transcripts: `content` and `toolInput` on the session-message endpoints; and
- live WebSocket traffic, including the initial connect snapshot and `evidence.created`, `session.message` / `session.delta` and `finding.upserted` events — each viewer socket gets a redacted copy while operators on the same broadcast receive the raw event. Browser runtime status for viewers additionally omits the executable path, as before.
- the global listings that mirror the WebSocket snapshot (`GET /api/state`, engagements, machines, sessions and approvals), so the same data cannot be read raw over HTTP instead.

Caido request listings and details (`GET /api/caido/requests`, `GET /api/caido/requests/<id>`) for unscoped `viewer` tokens are redacted the same way (engagement-pinned tokens receive `403`).

This is a read-time projection only: stored evidence, findings and transcripts are never mutated, and the SHA-256 evidence chain is unaffected. `operator` and `admin` tokens — and per-session agent tokens, which need raw tool output to work — continue to receive raw values.

### Admin-only endpoints

These return `403` to anyone who is not `admin`. Every endpoint below is install-wide, so they also return `403` to an `admin` token that is pinned to an engagement (`engagementId` set): those actions require an **unscoped** admin token, even inside your own engagement.

- everything under `/api/access/` (access tokens) and `/api/nodes/` (node tokens)
- `POST /api/machines` and `DELETE /api/machines/<id>`
- `/api/secrets` and `/api/caido/config`
- `/api/notifications/test`
- `POST /api/tailscale/serve`
- `PUT /api/settings/telemetry`

### Unscoped-token endpoints

These are not admin-only, but they act on the whole install rather than one engagement, so they require an **unscoped** token (the master token or an access token with no `engagementId`). Unscoped `operator` and `admin` tokens can use them; engagement-pinned tokens of any role and session tokens get `403`.

- `GET /api/metrics` (activity counts for the whole install)
- `POST /api/browser/install` (the shared browser runtime on a machine)
- approving a `browser_install` approval via `POST /api/approvals/<id>/resolve` (an engagement-pinned token can still deny it)
- `POST /api/machines/<id>/probe` and `POST /api/machines/<id>/readiness`
- `POST /api/engagements/sample` and `POST /api/engagements/import`
- `GET /api/caido/requests`, `GET /api/caido/requests/<id>`, and `POST /api/caido/requests/<id>/attach` (install-wide Caido proxy history)
- Burp proxy history, scanner issues, active-editor and Repeater-tab tools via `POST /api/burp/call` and `POST /api/agent/burp/call` (install-wide Burp project state; other Burp tools stay available to pinned and session tokens within their engagement's scope)

## Creating and managing access tokens

```sh
riftor share create alice --role operator --engagement <engagementId> --expires-hours 48
riftor share list
riftor share revoke <tokenId>
```

| Option | Meaning |
| --- | --- |
| `--role` | `admin`, `operator` (default) or `viewer`. |
| `--engagement <id>` | Pin the token to one engagement. |
| `--expires-hours <n>` | Expire after `n` hours. If omitted, the token has no automatic expiry. |

`create` prints the token and pairing URLs of the form `<url>/#token=<token>` for each way to reach the control plane (Tailscale DNS, Tailscale IP, Tailscale HTTPS and local). Send the right one to the person.

### Engagement-pinned tokens

A token with an `engagementId` can only touch that engagement. Requests for another engagement get `403`, state and WebSocket updates are filtered to that engagement, it gets `403` on the global `/mcp` endpoint, and it cannot create new engagements unless it is `admin`.

An engagement-pinned `admin` is an admin only inside that engagement. It gets `403` on every install-wide endpoint listed under [Admin-only endpoints](#admin-only-endpoints) — including minting access tokens (for its own engagement, another engagement, or unscoped) or node join tokens, adding or deleting machines, changing `/api/secrets` or `/api/caido/config`, sending a webhook test notification, toggling Tailscale serve, and changing the telemetry setting. Use an unscoped admin token for those. Engagement-pinned tokens of any role also get `403` on the [unscoped-token endpoints](#unscoped-token-endpoints), such as installing the browser runtime or probing machines.

## Session tokens

Each spawned agent session gets an ephemeral `RIFTOR_SESSION_TOKEN`, bound to its session, engagement and machine. The extension uses it to call back to the control plane. The token is valid until the session stops, settles or is archived — including when the control plane has restarted and no live runtime exists — and is revoked at that point. For an agent on a remote node, that includes restarts of the control plane, which stores only a SHA-256 digest of the token.

A session token:

- Uses its own engagement’s agent routes and `/api/agent/*`. The global `/mcp` endpoint requires an operator token.
- Creates findings in `needs_review`. Human review decisions require an operator.
- Edits, deletes, or attaches evidence to findings created by the session or one of its descendants while those findings are awaiting review, rejected, or marked as needing more evidence. It can also submit evidence without linking it to a finding.
- Guides, settles, or archives sessions in its own subtree, including itself and its descendants.
- Deletes notes with verified authorship from that session. Operators can delete older notes whose authorship predates this check.
- Delegates on its own machine. Omitting `machineId` uses that machine and requesting another returns `403`.

The engagement activity timeline records finding deletions and attributes them to the operator or session that deleted the finding.

For engagement-scoped access tokens, `POST /api/sessions` resolves relative workdir overrides against the workspace. Absolute overrides must stay within the local engagement workspace or the target machine’s absolute workspace. Riftor rejects overrides containing a `..` component or pointing into the Riftor data directory. Omit the workdir to use Riftor’s managed engagement workspace, which may reside inside the data directory. Session tokens create children through `/api/agent/delegate`, which uses the workspace configured for their machine.

## Who am I

`GET /api/auth/me` returns the principal for the token you send, with its role and any engagement pin.

## Network access

By default the control plane binds to loopback only. `riftor start --tailscale` binds `0.0.0.0` but accepts only loopback and Tailscale addresses. See [Remote nodes](/guides/remote-nodes/#1-expose-the-control-plane).
