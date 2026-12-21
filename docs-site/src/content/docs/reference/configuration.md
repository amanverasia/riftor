---
title: Configuration files
description: What lives in ~/.riftor, the environment variables Riftor reads, and which values are secret.
---

Riftor keeps state in a data directory, `~/.riftor` by default. Change it with `--data-dir` or `RIFTOR_DATA_DIR`. The directory is created with mode `0700`.

## Files

| File | Holds | Mode |
| --- | --- | --- |
| `config.json` | The operator token, as `{ "authToken": "..." }`. | `0600` |
| `secrets.json` | Integration settings: Caido, Burp, OSINT keys, webhooks. | `0600` |
| `telemetry.json` | The [telemetry](/reference/telemetry/) setting and a rotating install id. | `0600` |
| `riftor.db` | The SQLite database (WAL mode). | |
| `sessions/` | Per-session agent state. `--session-dir` is an argument to the agent runtime, not a Riftor CLI flag. | |
| `browser-profiles/` | Saved [browser auth profiles](/guides/browser/#auth-profiles), per engagement. | |

Riftor tightens `config.json` and `secrets.json` to `0600` if they are group or world readable.

Treat the whole data directory as sensitive. The database holds raw requests, responses and findings, and `browser-profiles/` holds live session cookies.

### If a file is corrupt

Riftor never silently discards a broken `config.json` or `secrets.json`. It copies the file to `<name>.corrupt-<timestamp>` first.
The copy is sensitive too. See [Access and privacy troubleshooting](/guides/access-troubleshooting/) for how to interpret the warning.

- **`config.json`:** Riftor refuses to start and does **not** mint a new token. Fix the JSON, or delete the file on purpose to start over. A new master token invalidates links that used the old master token. It does **not** revoke separately issued access tokens: their hashes are stored in `riftor.db`. Revoke them separately.
- **`secrets.json`:** Riftor starts, prints a warning with the backup path, and runs without the stored credentials until you restore the backup or fix the file.

## `config.json`

```json
{
  "authToken": "<random hex token minted on first run>"
}
```

Never share this file or paste its value anywhere. `RIFTOR_AUTH_TOKEN` overrides it.

## `secrets.json`

Every key is optional. Placeholders below are not real values.

```json
{
  "caidoUrl": "http://127.0.0.1:8080",
  "caidoToken": "<caido-token>",
  "burpMcpUrl": "http://127.0.0.1:9876",
  "burpMcpToken": "<burp-mcp-token>",
  "shodanApiKey": "<shodan-key>",
  "githubToken": "<github-token>",
  "webhookUrl": "https://example.invalid/webhook",
  "webhookEvents": ["approval.created", "budget.exceeded"],
  "webhookCooldownSec": 60,
  "engagementWebhooks": {
    "<engagementId>": { "url": "https://example.invalid/other", "events": ["approval.created"], "cooldownSec": 0 }
  }
}
```

You normally edit these in **Settings** rather than by hand. `GET /api/secrets` requires an unscoped admin. It returns service URLs, configuration flags and webhook metadata (event selections, cooldowns and per-engagement configuration status). It does not return keys, tokens or webhook URLs.

## Environment variables

| Variable | Effect |
| --- | --- |
| `RIFTOR_DATA_DIR` | Data directory. |
| `RIFTOR_AUTH_TOKEN` | Operator token, instead of `config.json`. Also read by client commands. |
| `RIFTOR_HOST`, `RIFTOR_PORT` | Bind host and port for `start`, and the target for client commands. Port defaults to `4777`; `RIFTOR_PORT=0` binds an ephemeral port for `start` only (client commands need the actual port). Invalid ports are rejected at startup. |
| `RIFTOR_TAILSCALE` | `1` or `true` behaves like `--tailscale`. |
| `RIFTOR_DB_PATH` | SQLite file path. Default `<data-dir>/riftor.db`. |
| `RIFTOR_LOG_REQUESTS` | `1` or `true` [logs every HTTP request](/guides/monitoring/#log-every-request), like `--log-requests`. |
| `RIFTOR_AUTO_UPDATE` | `0`, `false`, `off`, or `no` disables the source-checkout update check on `riftor start`. |
| `RIFTOR_EXTENSION_PATH` | Path to `riftor-extension.mjs`. |
| `RIFTOR_WEB_DIST` | Path to the built Web UI. |
| `CAIDO_URL`, `CAIDO_TOKEN` | Caido integration. |
| `BURP_MCP_URL`, `BURP_MCP_TOKEN` | Burp MCP integration. |
| `SHODAN_API_KEY` | For `riftor_recon` with `task: "shodan"`. |
| `GITHUB_TOKEN` (or `GITHUB_PAT`) | For `riftor_recon` with `task: "github_dorks"`. |
| `RIFTOR_WEBHOOK_URL` | Global [webhook](/guides/webhooks/) URL. |
| `DO_NOT_TRACK`, `RIFTOR_TELEMETRY` | Turn [telemetry](/reference/telemetry/) off. |

Environment variables take precedence over `secrets.json`.
