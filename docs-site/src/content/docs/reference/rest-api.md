---
title: REST API
description: Endpoints, parameters, paging and errors of the control plane's HTTP API and live event stream.
---

Mission Control, the CLI and the agent extension all use this API, and your scripts can too. It isn't versioned separately: it can change in any Riftor release, so check the [changelog](https://github.com/amanverasia/riftor/blob/main/CHANGELOG.md) before you upgrade something that depends on it. To drive Riftor from another AI tool, the [MCP server](/reference/mcp/) is usually the better fit.

## Requests

Send the token as a header, and JSON as the body:

```sh
curl -s http://127.0.0.1:4777/api/engagements \
  -H "Authorization: Bearer $RIFTOR_AUTH_TOKEN"
```

```sh
curl -s http://127.0.0.1:4777/api/engagements \
  -H "Authorization: Bearer $RIFTOR_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name": "Acme web", "scope": {"target": "acme.test", "inScope": ["*.acme.test"], "mode": "strict"}}'
```

Leave out fields you don't want to set. `null` means the same, except where the tables below say otherwise. If a field has the wrong type or an unknown value, the request fails with a message that names it, such as `scope.mode must be one of: strict, flexible`, and nothing is saved. Fields that don't exist are ignored.

Tokens in a query string are rejected, except on the [live event stream](#live-events). `GET /api/health` is the only endpoint that needs no token.

What you can call depends on the token. A `viewer` can only make `GET` requests and check a host against the scope, and sees [redacted data](/reference/access-rbac/#viewer-redaction-of-raw-engagement-data). Tokens limited to one engagement only see that engagement. The tables below mark the stricter cases:

- **unscoped**: needs a token that isn't limited to one engagement.
- **admin**: needs an unscoped `admin` token.

## Errors

Errors have a JSON body with an `error` message.

| Status | Meaning |
| --- | --- |
| `400` | Something in the request is missing or invalid. The message names the field. |
| `401` | No token, or one that is wrong, expired or revoked. |
| `403` | The token is valid but not allowed to do this, or the scope policy blocked it. |
| `404` | No such item, or no such endpoint. |
| `409` | Not possible right now, for example because the session isn't running or the approval was already decided. For approvals, the body includes `approval` and `retryable`. |
| `500` | Unexpected failure. The body has a `requestId` that also appears in the server log. |
| `502` | An agent, node, Burp or Caido failed or didn't answer. An agent that isn't installed is reported like this too. |
| `503` | The machine's node is offline. Try again when it is back. An approval stays pending until then. |

## Status

| Request | Returns |
| --- | --- |
| `GET /api/health` | `ok`, `version`, `bindMode`, `database` and `uptimeSec`. |
| `GET /api/metrics` | **unscoped** Requests and durations per route, and counts of sessions, pending approvals, nodes and live connections. |
| `GET /api/auth/me` | `principal`: the role, label, expiry and engagement limit of your token. |
| `GET /api/state` | `engagements`, `machines`, `sessions` and `approvals`: what Mission Control loads first. |

## Engagements

| Request | Details |
| --- | --- |
| `GET /api/engagements` | Returns `engagements`. |
| `POST /api/engagements` | Needs `name`. Also `workdir`, `noiseProfile` (`quiet`, `balanced`, `aggressive`), `budgetUsd` and `scope`: `target`, `inScope`, `outOfScope`, `mode` (`strict`, `flexible`), `platform`, `bountyRange`, `notes`. |
| `PATCH /api/engagements/<id>` | Any of `name`, `noiseProfile`, `budgetUsd` (`null` removes it), `status` (`active`, `paused`, `archived`) and a complete `scope`, with at least `target`, `inScope`, `outOfScope` and `mode`. |
| `DELETE /api/engagements/<id>` | **unscoped** Stops its sessions and deletes everything in it. |
| `GET /api/engagements/<id>/snapshot` | The whole engagement: `engagement`, `assets`, `exploration`, `findings`, `evidence` ([without captured contents](#evidence)), `evidenceChain`, `methodology`, `notes` and `orchestrationEvents`. |
| `PUT /api/engagements/<id>/scope` | Changes only the scope fields you send. |
| `POST /api/engagements/<id>/scope/check` | `host` to check. Returns a `verdict` (`in_scope`, `out_of_scope`, `unlisted`), the `matchedRule` and a `message`. |
| `POST /api/scope/parse` | Turns pasted program `text` into scope lists. Saves nothing. |
| `GET /api/engagements/<id>/archive` | A complete, unredacted [archive](/guides/archives/). Not for viewers. |
| `POST /api/engagements/import` | **unscoped** An archive as the body. |
| `POST /api/engagements/sample` | **unscoped** Creates the synthetic sample engagement. |

## Attack surface and planning

All paths below start with `/api/engagements/<id>`.

| Request | Details |
| --- | --- |
| `GET /assets` | Returns `assets`. |
| `POST /assets/bulk` | `items`, each with a `kind` (`root_domain`, `subdomain`, `ip`, `cidr`, `service`, `app`, `endpoint`, `parameter`) and a `value`, and optionally `parentValue`, `tags` and `metadata`. Merges with assets that already exist. |
| `PATCH /assets/<assetId>` | `coverageStatus`: `untested`, `in_progress`, `tested` or `out_of_scope`. |
| `GET /exploration` | Returns `nodes`. |
| `POST /exploration` | `kind` (`goal`, `intent`, `fact`, `finding`, `hint`) and `title`. Also `detail`, `status`, `parentId`, `assignedSessionId`, `anchorAssetIds`. |
| `PATCH /exploration/<nodeId>` | `status` (`open`, `in_progress`, `completed`, `proven`, `blocked`) or `detail`. |
| `GET /methodology` | Returns checklist `items`. |
| `POST /methodology/toggle` | `item` (name or ID), and optionally `checked` and `notes`. Without `checked`, a checked item is unchecked and the other way round. |
| `GET /notes`, `POST /notes`, `DELETE /notes/<noteId>` | To add one, send `text` and optionally `author`. |

## Findings

All paths below start with `/api/engagements/<id>`. See [Findings review](/guides/findings-review/) for how review state and status differ.

| Request | Details |
| --- | --- |
| `GET /findings` | Returns `findings`. |
| `POST /findings` | Needs `title`. Also `severity`, `confidence`, `status`, `description`, `endpoint`, `impact`, `remediation`, `cvss`, `cwe`, `reviewState`, `reviewRationale`, and the lists `steps`, `references`, `tags` and `assetIds`. Returns the `finding` and `possibleDuplicates`. |
| `PATCH /findings/<findingId>` | Any of the same fields. Changing the review state records who did it and when. |
| `DELETE /findings/<findingId>` | Keeps its evidence. |
| `GET /findings/duplicates` | Returns `groups` of likely duplicates. |
| `POST /findings/<findingId>/merge` | `duplicateId`: merged into this finding and marked as a duplicate. |

- `severity` is `critical`, `high`, `medium`, `low` or `info`, and `confidence` is `high`, `medium` or `low`.
- `status` is `open`, `confirmed`, `duplicate`, `wontfix`, `fixed` or `accepted`.
- `reviewState` is `needs_review`, `approved`, `rejected` or `needs_more_evidence`. Findings created by agents always start as `needs_review`.

## Evidence

All paths below start with `/api/engagements/<id>`.

| Request | Details |
| --- | --- |
| `GET /evidence` | Receipts without what they captured, plus `chainValid` and, if the chain is broken, `brokenAtId`. `findingId` limits the list to one finding. |
| `GET /evidence?ids=<id>,<id>` | The named receipts with `rawRequest`, `rawResponse` and `curlCommand`. IDs that don't exist are left out. |
| `POST /evidence` | `kind` (`http_exchange`, `caido_request`, `poc_script`, `command_output`, `screenshot`, `file`) and `title`. Also `findingId`, `assetId`, `rawRequest`, `rawResponse`, `curlCommand`, `filename`, `filePath` and `source` (`caido`, `http`, `agent`, `manual`). Returns the receipt without its contents. |

A single captured response can be megabytes, so lists, snapshots and live events leave the contents out.

:::note
Viewers see secrets as numbered placeholders such as `[REDACTED_BEARER_1]`. The numbers only match up within one response, so request the receipts you want to compare together.
:::

## Reports and activity

| Request | Details |
| --- | --- |
| `GET /api/engagements/<id>/report` | `format` (`markdown`, `hackerone`, `json`, `sarif`, `html`, `pdf`), `reviewFilter` (`non_rejected`, `approved`, `all`) and `redacted` (`true` by default; viewers can't turn it off). PDFs are base64, or a download with `raw=1`. |
| `GET /api/engagements/<id>/activity` | The timeline, newest first. Filter with `q`, `type` (comma-separated), `sessionId`, `machineId`, `since` and `until`. `limit` is 50 by default and 200 at most. Pass `nextCursor` back as `cursor` for the next page. |

## Sessions

| Request | Details |
| --- | --- |
| `GET /api/sessions` | Returns `sessions`. `engagementId` limits them to one engagement. |
| `POST /api/sessions` | Needs `engagementId`. Also `machineId`, `provider` (`omp`, `pi`, `acp`; by default `omp`, or `pi` if only that is installed), `role` (`operator`, `recon`, `tester`, `analyst`, `planner`, `orchestrator`, `red_teamer`, `report_maker`), `title`, `model`, `thinkingLevel`, `workdir`, `parentSessionId`, `initialPrompt`. |
| `GET /api/sessions/<id>/messages` | A page of the [transcript](#paging-through-a-transcript). |
| `POST /api/sessions/<id>/prompt` | `message`. If the agent is working, the message waits for the end of the turn. With `steer: true` it reaches the agent in the middle of it. |
| `POST /api/sessions/<id>/abort` | Ends the current turn. |
| `POST /api/sessions/<id>/stop`, `/resume` | Ends the agent process, or starts it again. |
| `POST /api/sessions/<id>/settle`, `/archive` | Optional `summary` or `reason`. |
| `GET /api/sessions/<id>/models` | Models the session can switch to. |
| `POST /api/sessions/<id>/model`, `/thinking` | `provider` and `modelId`, or `level`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, and for `omp` also `auto` and `persistent`. The returned `session` shows what the agent really uses, because it adjusts the level to the model. |
| `POST /api/sessions/<id>/reparent` | `parentSessionId`, or `null` for none. |
| `DELETE /api/sessions/<id>` | Stops the session and deletes its transcript. |
| `POST /api/engagements/<id>/scans` | `scanType` (`quick`, `baseline`, `full`), `target`, `customInstructions`. With `autonomous: true` and a `goal`, starts a planner instead. Also `machineId`, `provider`, `model`. |
| `POST /api/engagements/<id>/orchestrators` | `role` (`orchestrator`, `red_teamer`, `report_maker`, `planner`), `goal`, `target`, `title`, `parentSessionId`, `machineId`, `provider`, `model`. |

### Paging through a transcript

`GET /api/sessions/<id>/messages` returns the newest messages, oldest first within the page. `limit` is 200 by default and 1,000 at most. If there are earlier messages, the response has a `nextBefore` number. Pass it back as `before` to get the page before this one:

```sh
curl -s "http://127.0.0.1:4777/api/sessions/$SESSION_ID/messages?before=801" \
  -H "Authorization: Bearer $RIFTOR_AUTH_TOKEN"
```

```json
{ "messages": [{ "seq": 601, "role": "assistant", "kind": "text", "content": "..." }], "nextBefore": 601 }
```

When `nextBefore` is missing, you have reached the start. Page boundaries don't shift while the session keeps running.

## Approvals

| Request | Details |
| --- | --- |
| `GET /api/approvals` | Every pending approval, then the 100 newest decided ones. `status` limits the list to `pending`, `approved`, `denied` or `expired`. |
| `POST /api/approvals/<id>/resolve` | `approved` (`true` or `false`), and optionally `note`, `value` (the answer to an agent's question) and `allowHostForEngagement` (adds the host to the scope). |

## Machines and nodes

| Request | Details |
| --- | --- |
| `GET /api/machines` | Returns `machines` with their capabilities. |
| `POST /api/machines` | **admin** `name`, `sshTarget`, `sshPort`, `sshIdentityFile`, `remoteWorkdir`. |
| `DELETE /api/machines/<id>` | **admin** Stops its sessions. For a node, also revokes its join token and disconnects it. The local machine can't be deleted. |
| `POST /api/machines/<id>/probe` | **unscoped** Checks the connection and lists installed tools. |
| `POST /api/machines/<id>/readiness` | **unscoped** Also checks agent sign-ins, unless `checkAuth` is `false`. `refresh: true` skips the cache. |
| `GET /api/machines/<id>/models` | `provider` is `omp` by default. `refresh=1` skips the cache. |
| `GET /api/nodes/tokens`, `POST /api/nodes/tokens`, `DELETE /api/nodes/tokens/<id>` | **admin** To create one, send `label` and `expiresInHours`, which can't be `null`. The response has the `joinCommand`. |

## Browser

All paths except the last two start with `/api/engagements/<id>/browser`. See [Riftor Browser](/guides/browser/).

| Request | Details |
| --- | --- |
| `GET /contexts`, `POST /contexts`, `DELETE /contexts/<contextId>` | To open one, send `url`, `machineId`, `profileName` and `label`. |
| `GET /contexts/<contextId>/frame` | The latest JPEG, or `204` if there is none. `format=json` returns the frame and the context together. |
| `POST /contexts/<contextId>/input` | One event with a `type`: `click`, `type`, `key`, `scroll`, `navigate`, `back`, `forward` or `reload`. |
| `POST /contexts/<contextId>/screenshot` | Saves a screenshot as evidence. `title`, `findingId`, `format` (`jpeg`, `png`). |
| `GET /profiles`, `DELETE /profiles/<name>` | Saved sign-in profiles. |
| `POST /contexts/<contextId>/save-profile`, `/load-profile` | `name`. |
| `GET /api/browser/status` | Browser runtime of every machine, or of `machineId`. |
| `POST /api/browser/install` | **unscoped** `machineId`. |

## Integrations and settings

| Request | Details |
| --- | --- |
| `GET /api/caido/status`, `PUT /api/caido/config` | Changing the `url` or `token` is **admin**. |
| `GET /api/caido/requests`, `GET /api/caido/requests/<id>` | **unscoped** `filter` is an HTTPQL expression. `limit` is 30 by default and 100 at most. |
| `POST /api/caido/requests/<id>/attach` | **unscoped** `engagementId`, and optionally `findingId` and `title`. |
| `GET /api/burp/status`, `GET /api/burp/tools` | The connection, and the tools Burp offers. |
| `POST /api/burp/call` | `name`, `arguments` and `engagementId`. Checked against the engagement's scope. |
| `GET /api/secrets`, `PUT /api/secrets` | **admin** Any of `caidoUrl`, `caidoToken`, `burpMcpUrl`, `burpMcpToken`, `shodanApiKey`, `githubToken`, `webhookUrl`, `webhookEvents`, `webhookCooldownSec`, and `engagementWebhook` to override the [webhook](/guides/webhooks/) for one engagement. Reading says which keys are set, never their values. |
| `POST /api/notifications/test` | **admin** Sends a test webhook, optionally for one `engagementId`. |
| `GET /api/access/tokens`, `POST /api/access/tokens`, `DELETE /api/access/tokens/<id>` | **admin** To create one, send `label`, `role`, `engagementId` and `expiresInHours`. `role` and `expiresInHours` can't be `null`, so that a mistake doesn't create a token with more rights or a longer life than intended. |
| `GET /api/tailscale/status`, `POST /api/tailscale/serve` | Turning serve on or off with `enable` is **admin**. `httpsPort` is 443 by default. |
| `/api/settings/telemetry` | See [Privacy settings API](/reference/privacy-api/). |

## Live events

Connect a WebSocket to `/ws?token=<token>`. Browsers can't set headers on a WebSocket, so this is the one place where the token goes into the URL.

The first message has the type `snapshot` and contains the same data as `GET /api/state`. After that, every message is one JSON object with a `type`:

| Type | Sent when |
| --- | --- |
| `heartbeat` | Every 15 seconds. If you hear nothing for longer, reconnect. |
| `engagement.updated`, `engagement.deleted` | An engagement changed. |
| `session.updated` | A session changed status, title, cost or activity. |
| `session.message` | A message was added to a transcript. |
| `session.delta` | An agent is writing. `delta` is the next piece of text. The finished text follows as `session.message`. |
| `approval.created`, `approval.resolved` | An agent needs a decision, or got one. |
| `finding.upserted`, `finding.deleted` | A finding changed. |
| `evidence.created` | A receipt was stored. Doesn't include its contents. |
| `asset.upserted`, `exploration.upserted`, `methodology.updated` | The attack surface, plan or checklist changed. |
| `note.created`, `note.deleted` | A note changed. |
| `orchestration.event` | Work was delegated, reported or guided between sessions. |
| `activity.created` | Something was added to the timeline. |
| `machine.updated` | A machine came online, went offline or was probed. |
| `browser.context.updated`, `browser.context.closed`, `browser.runtime.updated` | The browser changed. |

New types can appear in any release, so ignore the ones you don't know. Events sent while you were disconnected are not repeated: load the state again after you reconnect. The server closes the connection with code `4001` when the token expires or is revoked. It also disconnects a client that stops reading, because that client would otherwise miss events without knowing.

## Agent routes

Endpoints under `/api/agent/` exist for the [extension](/guides/runtimes/#the-extension) inside agent sessions, which signs in with a [session token](/reference/access-rbac/#session-tokens). They can change together with the extension, so don't build on them.
