# Riftor telemetry ingest Worker

Cloudflare Worker + D1 that receives the anonymous usage data described in
[issue #59](https://github.com/amanverasia/riftor/issues/59) and the main README
("Usage data"). It lives in this public repo so anyone can audit what happens to
the data after it leaves a control plane.

The ingest and health endpoints are public. The stats API requires the collector
stats token. The dashboard uses a path-scoped Cloudflare Access application.
CORS and `*.workers.dev` URLs are disabled.

| Route | Access | Purpose |
| --- | --- | --- |
| `POST /v1/heartbeat` | anyone | Heartbeat from a release control plane. Replies `{ "intervalSec": N }`. |
| `POST /v1/rollup` | anyone | Daily rollup (accepts both v1 from v1.6.0 installs and v2). One per install per finished UTC day; repeats are ignored. |
| `GET /v1/stats` | `Authorization: Bearer $STATS_TOKEN` | Private aggregate stats (live, DAU/WAU/MAU, mixes, 30-day model/token, report, and probe totals). |
| `GET /v1/stats/dashboard` | Cloudflare Access browser sign-in | Private HTML dashboard with install activity, version adoption, runtime mix, and model usage. |
| `GET /healthz` | anyone | Liveness. |

Payloads must pass the same strict validators the client uses
(`packages/contracts/src/telemetry.ts`). The request IP, headers and body are never
stored or logged, and request logs (`observability`) are off.

## Free tier

Designed to stay inside the Cloudflare free plan (100k Worker requests/day shared
by the whole account, D1 100k rows written / 5M rows read per day, 5 cron
triggers per account).

- **Heartbeat every 15 minutes** (client default). An install running all day sends
  96; a typical 8-hour day about 32.
- **2 D1 rows written per stored heartbeat, or 3 for the first of the day.**
  This includes the budget reservation. Tables use `WITHOUT ROWID` and have
  no secondary indexes.
- **One hourly cron trigger** refreshes the dashboard snapshot. Each successful
  refresh uses two rows of the daily write budget, including the reservation.
  Dashboard requests read that row by primary key. About 1 stored heartbeat in
  2000 attempts a bounded cleanup of expired ingest rows.
- **Remote throttle without a release.** Raise `HEARTBEAT_INTERVAL_SEC` (900 to
  86400) in `wrangler.jsonc` and redeploy. Clients follow it, but never send faster
  than their own 15-minute default.
- **Kill switch.** `INGEST_PAUSED = "1"` acknowledges everything without touching
  D1 and backs clients off to one heartbeat a day.
- **Daily write budget.** `WRITE_BUDGET_PER_DAY` (default 20,000, 20% of the
  account's D1 limit) caps every row this Worker writes, the budget row included.
  Once spent, heartbeats are acknowledged without writing and rollups get `503`
  (clients keep the day and retry), until midnight UTC. As the budget passes 50% /
  80%, heartbeat replies double / quadruple `intervalSec`. `GET /v1/stats` shows
  `writeBudget.usedToday`.
- **Replays are free.** A heartbeat from an install seen in the last 10 minutes, or
  a rollup already received, is answered from a read and writes nothing.
- If the free limits are hit anyway, Cloudflare rejects requests until midnight UTC.
  Clients drop failed sends silently. On the free plan there is no overage billing.

> [!WARNING]
> The 100k requests/day is per **account**, shared with every other Worker on it. If
> telemetry ever gets close, raise `HEARTBEAT_INTERVAL_SEC` first. Check usage under
> Workers & Pages → Overview.

## Abuse protection

The ingest endpoints must be unauthenticated (installs are anonymous), so anyone
can send well-formed payloads. Forged data can skew the numbers; keep stats
private and treat them as approximate. To protect the rest of the account:

1. **Write budget** (above): forged traffic can never use more than
   `WRITE_BUDGET_PER_DAY` D1 rows a day.
2. **Rate-limiting rule** in the `riftor.dev` zone. Cloudflare Free matches
   request paths across the zone. The rule covers both ingest paths and blocks
   bursts before they reach the Worker. In Security → WAF → Rate limiting rules,
   use these settings:
   - Expression: `http.request.uri.path in {"/v1/heartbeat" "/v1/rollup"}`
   - Characteristics: IP, counted per Cloudflare location
   - Threshold: 10 requests per 10 seconds
   - Action: Block for 10 seconds

A flood spread across many IPs can still use up the account's Worker request
quota for the day. Only a separate Cloudflare account fully isolates that.

## Tooling

The Worker has its own Bun lockfile so the root workspace does not need to
install Wrangler. Install the workspace dependencies from the repository root
first for TypeScript and the shared test fixtures. Then, in `infra/telemetry`,
run `bun install --frozen-lockfile`. `bun run build` does a local dry run.

## Deploy

```bash
bun run migrate:remote       # schema (idempotent)
bun run deploy
bun run wrangler secret put STATS_TOKEN   # >= 24 chars, e.g. openssl rand -hex 32
```

## Read stats

```bash
curl -s -H "Authorization: Bearer $(cat ~/.config/riftor/telemetry-stats-token)" \
  https://telemetry.riftor.dev/v1/stats | jq
```

Open `/v1/stats/dashboard` on the collector to view the latest hourly snapshot.
Each page includes its UTC generation time. If refreshes stop, the last snapshot
remains available and is marked overdue after two hours.

The Worker requires the authenticated Access audience to match
`DASHBOARD_ACCESS_AUD`. If you recreate the Access application, update the audience
in both `vars` and `access.dev` in `wrangler.jsonc`.

For local preview, apply migrations with `bun run migrate:local`, then run
`bun run dev` on loopback. Wrangler simulates the
dashboard's Access audience in local development. Visit `/__scheduled` to
generate the first snapshot.

## Tests

`bun run test` here runs `src/worker.test.ts` in isolation. It also runs as
part of the root `bun run test`, using a bun:sqlite stand-in for
D1 and the real control-plane `TelemetrySender` end to end. `tsc -p infra/telemetry`
is part of the root `bun run typecheck`.
