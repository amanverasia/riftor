---
title: CLI reference
description: Command summaries, options and defaults for the Riftor CLI.
---

The `riftor` command starts the control plane and talks to a running one. Run `riftor --help` for the built-in summary and `riftor --version` (or `riftor version`) for the version.

Unknown flags are rejected with a usage message instead of being ignored. A flag that takes a value must have one: `--engagement` with a missing or empty value is an error, not the same as leaving the flag out. Boolean flags accept `--json`, `--json=true` and `--json=false`; any other value is rejected. `--` ends flag parsing, so everything after it is positional.

## Connection flags

Commands that talk to the control plane accept the flags below. `update`, `browser` and local `telemetry` commands work without a running control plane. `start`, `doctor` and `node join` have their own options.

| Flag | Meaning | Default |
| --- | --- | --- |
| `--url <url>` | Control plane base URL, for example `http://127.0.0.1:4777`. A missing scheme becomes `http://`. | built from host and port |
| `--host <host>` | Control plane host. | `RIFTOR_HOST` or `127.0.0.1` |
| `--port <port>` | Control plane port. | `RIFTOR_PORT` or `4777` |
| `--token <token>` | Auth token. | `RIFTOR_AUTH_TOKEN`, else `authToken` in `<data-dir>/config.json` |
| `--data-dir <dir>` | Directory that holds `config.json`. | `RIFTOR_DATA_DIR` or `~/.riftor` |
| `--timeout <seconds>` | Request timeout. | 15 |

Read-only commands never create `~/.riftor/config.json`. Only `riftor start` does. Add `--json` to any command that lists it below for machine-readable output.

## `riftor telemetry`

```text
riftor telemetry [status | on | off | preview] [--data-dir <dir>] [--json]
```

| Command | Effect |
| --- | --- |
| `status` (default) | Show the saved preference, effective status, endpoint and settings path. |
| `off` | Save a local opt-out. |
| `on` | Enable the local setting. Environment opt-outs still take precedence and source builds do not send. |
| `preview` | Show the next heartbeat and the next daily summary in the queue, or an example if there is none. Sends nothing. |

These commands use the local data directory (`--data-dir`, then `RIFTOR_DATA_DIR`, then `~/.riftor`). If `--data-dir` is there without a directory, they stop with an error and change nothing. Only `preview` can query a running control plane: it does so when you explicitly pass `--url`, `--host`, `--port` or `--token`. See [Telemetry and opt-out](/reference/telemetry/) for the fields and environment overrides.

## `riftor start`

```text
riftor start [--port 4777] [--host 127.0.0.1] [--tailscale] [--serve] [--data-dir ~/.riftor] [--no-open] [--no-auto-update] [--log-requests]
```

Starts the control plane and prints the Mission Control URL with your token. The token is printed only when stdout is a terminal; when output is piped or logged, only the bare URLs print, plus a hint that the master token is stored in `<data-dir>/config.json` — paste it on the sign-in screen (or run `riftor status` after signing in) to use a detached instance.

| Flag | Meaning |
| --- | --- |
| `--port <port>` | Listen port. Default `4777`. |
| `--host <host>` | Bind host. Default `127.0.0.1`, or `0.0.0.0` with `--tailscale`. |
| `--tailscale` | Bind for your Tailnet and accept only loopback and Tailscale source addresses. |
| `--serve` | Also publish HTTPS with `tailscale serve`. Implies `--tailscale`. |
| `--data-dir <dir>` | Data directory. Default `~/.riftor`. |
| `--no-open` | Do not open a browser. |
| `--no-auto-update` | Skip the source-checkout update check and relaunch. Also disabled by `RIFTOR_AUTO_UPDATE=0`. |
| `--log-requests` | Write one JSON line per HTTP request to stderr. See [Monitoring and logs](/guides/monitoring/#log-every-request). |

On a git source checkout, `start` checks the tracked upstream before boot, fast-forwards, installs dependencies, rebuilds, and relaunches itself so the new server code runs. If an update fails after the checkout has advanced, startup exits and the next start retries the unfinished update. You can also retry with `bun run riftor update` from inside the checkout (a bare `riftor` would update a standalone install, if one is on your `PATH`, instead of the checkout). A running control plane checks again every six hours and warns when a restart will apply an update; it does not hot-swap server code. Standalone installs skip this check.

It warns if Tailscale is requested but not installed or not running, and still starts.

It runs until you press Ctrl+C or close its terminal. That also ends the agents on this machine with the commands they're running, while agents on [remote nodes](/guides/remote-nodes/#network-drops) keep running. Use `nohup riftor start &` to keep it running without a terminal.

## `riftor doctor`

```text
riftor doctor [--json]
```

Runs local checks (config file and permissions, Web UI bundle, port, Tailscale, evidence chain, SQLite) and reports `PASS`, `WARN` or `FAIL` for each. Exits `1` if any check fails. Accepts `--data-dir`, `--host`, `--port` and `--url` to point it at a setup.

## `riftor update`

```text
riftor update [--check] [--no-build] [--dir <path>]
```

Updates Riftor in place, whichever way it was installed:

- **Shell installer** (`install.sh`): looks up the latest release, downloads the tarball for your platform, verifies it against the release's `SHA256SUMS.txt`, checks that the new binary runs, then swaps the install directory. If a download breaks off, it tries up to five times. Your existing wrapper in `~/.local/bin` keeps working. A failed or interrupted update leaves the old install untouched.
- **Homebrew**: runs `brew update` and `brew upgrade amanverasia/riftor/riftor`. The formula is updated a little after each release. Until then, the command tells you that Homebrew doesn't have the new version yet.
- **Git source checkout**: verifies the branch tracks an upstream and has no uncommitted tracked changes, then fetches, fast-forwards, runs `bun install` and `bun run build`. It finds the checkout from the CLI location or the current directory.

Standalone installs never downgrade. They honour the same `RIFTOR_VERSION`, `RIFTOR_REPO` and `RIFTOR_RELEASE_BASE_URL` overrides as the shell installer. Restart `riftor start` and any `riftor node join` daemons afterwards.

On a source checkout, `riftor start` runs this same check automatically before boot (disable with `--no-auto-update` or `RIFTOR_AUTO_UPDATE=0`) and relaunches when it applies an update.

| Flag | Meaning |
| --- | --- |
| `--check` | Report whether an update is available, without changing anything. |
| `--no-build` | Source checkouts only: pull and install dependencies, but skip `bun run build`. |
| `--dir <path>` | Update the source checkout at this path instead of the running install. |

On a source checkout, `update` needs `git` and Bun, and refuses to pull when the branch has diverged or the working tree has uncommitted tracked changes.

## `riftor browser`

```text
riftor browser status [--json] [--dir <path>]
riftor browser install [--force] [--dir <path>]
```

Manages the headless Chromium the [Riftor Browser](/guides/browser/) uses. `status` shows which runtime Riftor would use and where it came from (`env`, `managed`, `system` or `playwright_cache`). `install` downloads Chrome for Testing `chrome-headless-shell` with a progress bar. It does nothing if a Chromium-based browser is already found, unless you pass `--force`.

| Flag | Meaning |
| --- | --- |
| `--dir <path>` | Runtime directory. Default: `<data dir>/browser-runtime`, that is `~/.riftor/browser-runtime` or `$RIFTOR_DATA_DIR/browser-runtime`. |
| `--force` | Download a managed Chromium even when another runtime is available. |
| `--json` | `status` only: print the result as JSON. Rejected on `install`, as `--force` is on `status`. |

Managed install covers macOS (arm64 and x64) and Linux x64. On Linux arm64, install Chromium with your package manager or set `RIFTOR_BROWSER_PATH`.

## `riftor status`

```text
riftor status [--json]
```

Prints counts of engagements, machines (and how many are online), sessions (and how many are working or blocked) and pending approvals.

## `riftor tailscale`

```text
riftor tailscale [--json]
```

Shows Tailscale state, bind mode, your reachable URLs and your peers.

## `riftor sessions`

```text
riftor sessions list [--json]
```

Lists sessions.

## `riftor tui`

```text
riftor tui [--engagement <id>]
```

Opens a live dashboard in the terminal: what needs you, the agents with their transcripts, the goal and the fleet. You can answer approvals, and steer, cancel, stop or resume sessions. `--engagement` opens that engagement first; otherwise it opens the first one your token can see. It needs an interactive terminal. See [Terminal dashboard](/guides/terminal/).

## `riftor attach`

```text
riftor attach <sessionId>
```

Prints the transcript, then streams live output, including anything emitted while the transcript was loading and any approval already pending for the session. If the connection drops, attach says so and reconnects, resyncing without repeating output; an expired or revoked token is reported instead of retried. Type a line to send a prompt. `/abort` aborts the current turn. `/quit` or `/exit` detaches.

## `riftor approvals`

```text
riftor approvals [--json]
riftor approvals approve <approvalId>
riftor approvals deny <approvalId>
```

With no subcommand, lists pending approvals. `--json` applies to listing only, not to `approve`/`deny`.

## `riftor engagements`

```text
riftor engagements list [--json]
riftor engagements create <name> --target <host> [--in-scope a,b] [--out-of-scope c] [--mode strict|flexible]
riftor engagements seed-sample
riftor engagements export <engagementId> [--out <file.json>]
riftor engagements import <file.json>
```

| Flag | Applies to | Meaning |
| --- | --- | --- |
| `--target <host>` | `create` | Required. Primary target. |
| `--in-scope <a,b>` | `create` | Comma-separated in-scope entries. Defaults to the target. |
| `--out-of-scope <c>` | `create` | Comma-separated exclusions. |
| `--mode <mode>` | `create` | `strict` (default) or `flexible`. |
| `--out <file>` | `export` | Output path. Default `<slug>-archive.json`. |

`seed-sample` creates a synthetic engagement made of invented `.test` fixtures. See [Archives](/guides/archives/) for export and import.

## `riftor machines`

```text
riftor machines list [--json]
riftor machines add <name> --ssh <user@host> [--ssh-port 22] [--identity ~/.ssh/id] [--workdir /tmp/riftor] [--no-auth]
riftor machines probe <machineId> [--no-auth] [--refresh] [--json]
```

| Flag | Applies to | Meaning |
| --- | --- | --- |
| `--ssh <user@host>` | `add` | Required. SSH target. |
| `--ssh-port <port>` | `add` | SSH port. Default 22. (`--port` is the control-plane connection flag.) |
| `--identity <file>` | `add` | SSH identity file. |
| `--workdir <dir>` | `add` | Remote working directory. |
| `--no-auth` | `add`, `probe` | Skip the provider sign-in check. |
| `--refresh` | `probe` | Ignore cached results. |

`probe` exits `1` when the machine is `BLOCKED`. See [Remote nodes](/guides/remote-nodes/).

## `riftor share`

```text
riftor share create <label> [--role operator|viewer|admin] [--engagement <id>] [--expires-hours <hours>]
riftor share list [--json]
riftor share revoke <tokenId>
```

Manages [access tokens](/reference/access-rbac/). `create` prints the raw token once, plus ready-to-open URLs. The default role is `operator`. `--engagement` pins the token to one engagement. `--expires-hours` takes a positive integer. **There is no automatic expiry if you omit it.**

## `riftor node`

```text
riftor node join <url> [--token-stdin | --token <rfn_...>] [--name <label>] [--workdir ~/.riftor-node] [--machine-id <id>]
riftor node token create <label> [--expires-hours <hours>]
riftor node token list [--json]
riftor node token revoke <tokenId>
```

Node tokens have **no automatic expiry** unless you specify a positive integer with `--expires-hours`.

`join` runs the node daemon in the foreground until you press Ctrl+C or close its terminal, which also ends its agents. It stops with an error if its token is revoked or another node connects with it. The URL can also be passed as `--url`. The join token is resolved from `--token-stdin` (first line of stdin), else the `RIFTOR_NODE_TOKEN` environment variable, else `--token` — prefer stdin or the environment so the token never appears in `ps` output or shell history. The daemon sends it in the WebSocket `Authorization` header, never in the URL. See [Remote nodes](/guides/remote-nodes/).

## Exit status

Commands print `Error: ...` and exit `1` on failure. `doctor` and `machines probe` also exit `1` when they find a blocking problem.
