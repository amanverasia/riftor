---
title: Monitoring and logs
description: Check that the control plane is healthy, see what it is doing, and trace a slow or failed request.
---

Everything on this page stays on your machine. It is separate from [usage telemetry](/reference/telemetry/).

## Check that it is healthy

`GET /api/health` needs no token, so any uptime checker can call it:

```sh
curl -s http://127.0.0.1:4777/api/health
```

```json
{
  "ok": true,
  "service": "riftor",
  "version": "1.13.0",
  "bindMode": "loopback",
  "database": "ok",
  "uptimeSec": 5231
}
```

If the server runs but can't read its database, the status is `503`, `ok` is `false` and `database` is `unreadable`. [`riftor doctor`](/reference/cli/#riftor-doctor) reports this too, along with other common problems.

## See what it is doing

`GET /api/metrics` counts what has happened since the server started. It covers the whole install, so it needs a token that isn't limited to one engagement.

```sh
curl -s http://127.0.0.1:4777/api/metrics -H "Authorization: Bearer $RIFTOR_AUTH_TOKEN"
```

| Field | Meaning |
| --- | --- |
| `uptimeSec`, `memoryBytes` | How long the server has run, and how much memory it uses. |
| `databaseBytes` | Size of the SQLite database. |
| `liveConnections` | Open Mission Control tabs and `riftor attach` sessions. |
| `connectedNodes` | Remote nodes that are connected now. |
| `sessions` | Agent sessions by status. |
| `pendingApprovals` | Approvals that agents are waiting on. |
| `http.requests`, `http.clientErrors`, `http.serverErrors` | All requests, and those that failed with a `4xx` or `5xx` status. |
| `http.routes` | The same per route, with the average and longest duration in milliseconds. Routes that took the most time in total come first. |

## Log every request

Start the control plane with `riftor start --log-requests`, or set `RIFTOR_LOG_REQUESTS=1` if something else starts it. Each HTTP request then adds one JSON line to stderr:

```json
{"event":"http.request","at":"2026-01-02T12:00:00.000Z","requestId":"947ccb3d-0cd3-4975-b184-6a0db02a2c64","route":"GET /api/engagements/:id/findings","status":200,"durationMs":1.4}
```

The log has no tokens, query strings, IDs, names or request contents: `:id` stands for every part of a path that isn't a fixed word. It is off by default, because an open browser tab alone can make a request every second.

## Trace one request

Every API response has an `X-Request-Id` header with the same ID as its log line. An unexpected failure (`500`) is always logged, even without `--log-requests`. That line has the ID and the places in Riftor's code where it failed, but not the error message, which could contain private data. Include both when you [report a problem](https://github.com/amanverasia/riftor/issues).

## Errors outside of a request

Riftor keeps running if something unexpected fails in the background, or if a node sends something that it can't process. It then logs what it was doing, the kind of error and where it happened:

```json
{"event":"unexpected_error","during":"node.session.frame from a node","error":"TypeError","locations":["nodeHub.ts:489:12"]}
```

The error message is left out here too. An error code is included if there is one: `SQLITE_FULL`, for example, means that the disk is full. Agents go on in that case, and Riftor saves what they did once there is space again.
