# Riftor

**Multi-machine red-team agent harness and mission control.**

Riftor combines multi-machine agent orchestration (inspired by [T3 Code](https://github.com/pingdotgg/t3code) and [Herdr](https://github.com/herdrdev/herdr)) with a structured offensive security engine (inspired by [ARTEX](https://github.com/BaaRai/ARTEX)). It drives your existing **`omp`**, **`pi`**, and **ACP** agents locally and over SSH from one Mission Control UI and CLI daemon — sharing a single engagement scope, Asset & Exploration graphs, OWASP methodology tracker, Caido proxy history, and tamper-evident SHA-256 evidence vault.

**Full documentation: [https://docs.riftor.dev](https://docs.riftor.dev)**

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md)

---

## Core Capabilities

- **Multi-Machine Control Plane & Outbound Node Relay:** Connect local hosts and remote Kali/Linux boxes over Tailscale or NAT using `riftor node join` (outbound auto-reconnecting WebSocket daemon, zero SSH keys or inbound ports required) — plus optional SSH fallback. Riftor execution-verifies local pentest binaries (`brokenTools` detection prevents falsely advertising broken tools like Python `httpx`), runs pre-launch machine & credential readiness diagnostics (`POST /api/machines/:id/readiness`) including remote `riftor node join` OAuth expiry reporting (`providerAuthStatus`), and exposes `riftor_machines` and `riftor_sessions` directly to agents.
- **Paper Light & Warm Ink Dark Mission Control:** T3-Code-inspired CSS token palette defaulting to **Paper Light** (with **Warm Ink Dark** and **System** modes), starting on an **Overview Dashboard** with a prioritized **Attention Queue**, actionable coverage/session/review KPI cards, live fleet health, **Guided First-Engagement Setup Wizard**, **Searchable Activity Timeline** & URL navigation state, grouped/searchable Markdown **Ops Console**, durable `--session-dir` **Session Resume**, full **Engagement Edit/Delete**, and optional Caido integration tucked inside **Settings**.
- **Tailscale Remote & Multi-User RBAC:** Expose Mission Control strictly to your Tailnet (`--tailscale`, with optional `--serve` HTTPS) and issue scoped multi-user access tokens (`admin` / `operator` / `viewer`, optional engagement restriction & expiry) from the CLI or **Tailscale & Access** tab. Viewers are strictly read-only across both REST and UI.
- **Hard Scope & Dangerous Command Gates:** Quote-aware, heredoc-safe scope matching skips non-network Riftor tools (`riftor_scope`, `riftor_asset`, `riftor_exploration`, etc.), local file commands, and OSINT infrastructure, while surfacing one-click **Allow Once** / **Allow Host for Engagement** / **Deny** approval controls with operator attribution.
- **Dual-Graph Asset & Exploration Tracking:** Shared **Asset Graph** (`root_domain`, `subdomain`, `ip`, `cidr`, `service`, `app`, `endpoint`, `parameter`) with coverage states (`untested`, `in_progress`, `tested`, `out_of_scope`) + per-engagement **Exploration Graph** (`goal`, `intent`, `fact`, `finding`, `hint`).
- **Evidence Receipts, Human Finding Review & Redacted Reports:** Every HTTP exchange, Caido request, and PoC artifact is linked into a SHA-256 hash chain per engagement (`verifyEvidenceChain`) with provenance metadata. Triage findings in a searchable review queue (`needs_review`, `approved`, `rejected`, `needs_more_evidence`) with side-by-side receipt comparison, assisted duplicate detection & transactional receipt merging (`GET /api/engagements/:id/findings/duplicates`, `POST /api/engagements/:id/findings/:findingId/merge`) that preserves the SHA-256 chain, and preview/export redacted reports by default in **Markdown**, **HackerOne**, **JSON**, **SARIF 2.1.0**, **HTML**, and **PDF**.
- **Portable Archives, Webhooks & Budget Guardrails:** Export and import chain-verified engagement archives (`riftor engagements export|import`), track engagement spend against `budgetUsd` in the Attention Queue and enforce runtime `budget_limit` approval gates pausing over-budget turns for one-turn operator override, and route out-of-band webhook alerts (Slack, Discord, ntfy, or generic JSON) with per-engagement webhook routing overrides and cooldown windows from **Settings**.
- **Zero Docker / Postgres Required (Standalone Installers & E2E Verified):** Built with TypeScript + Bun + SQLite (`bun:sqlite` WAL). Install via Homebrew (with a formula generated for each release), checksum-verified POSIX shell (`install.sh`) or Node/Bun (`scripts/riftor-install.mjs`) installers, package executables with `bun run build:binary`, and run headless Playwright E2E smoke verification with `bun run test:e2e`.

---

## Quickstart

Requirements:
- [Bun](https://bun.sh) (`>= 1.4.2`)
- At least one supported agent CLI installed and authenticated (`omp` and/or `pi`)

```bash
bun install
bun run build
bun run riftor start
```

`riftor start` boots the Control Plane on `http://127.0.0.1:4777`, generates a private operator token in `~/.riftor/config.json` (`0600`), probes local tools/providers, and prints your Mission Control URL. In an interactive terminal the URL carries the operator token:

```text
Local URL: http://127.0.0.1:4777/#token=<operator-token>
```

When stdout is not a TTY (piped, logged, CI, tmux capture, detached), the token is **not** printed. You get bare URLs plus a hint pointing at `~/.riftor/config.json`; open Mission Control and paste the token on the sign-in screen, or run `riftor status` after signing in. On a git source checkout `riftor start` first checks the tracked upstream, applies any update, rebuilds, and relaunches before boot; pass `--no-auto-update` or set `RIFTOR_AUTO_UPDATE=0` to opt out.

The Web UI strips the token from the address bar while preserving other navigation parameters. If the link contains a different token from the one already saved in this browser, it asks before replacing it. Cancelling keeps the current token and still removes the token from the URL.

### Standalone Install (macOS & Linux)

```bash
# Checksum-verified shell installer
curl -fsSL https://riftor.dev/install.sh | sh

# Homebrew
brew tap amanverasia/riftor https://github.com/amanverasia/riftor
brew install amanverasia/riftor/riftor

# Zero-dependency Node / Bun installer script
bun scripts/riftor-install.mjs   # or: node scripts/riftor-install.mjs
```

To upgrade later, run `riftor update` (or `riftor update --check` to just look). It detects how Riftor was installed. Installer installs download, checksum-verify and swap in the latest release. Homebrew installs upgrade through `brew`. Source checkouts pull and rebuild.

---

## Remote Access Over Tailscale & Multi-User Tokens

Start Riftor bound for your Tailnet (rejecting non-Tailscale/non-loopback source IPs with HTTP `403`):

```bash
bun run riftor start --tailscale
# Optional: also publish HTTPS via `tailscale serve`
bun run riftor start --tailscale --serve
```

Mint scoped pairing links for teammates (`admin`, `operator`, or read-only `viewer`, optionally pinned to one engagement):

```bash
bun run riftor share create alice --role operator --engagement <eng_id> --expires-hours 48
bun run riftor share list
bun run riftor share revoke <tok_id>
bun run riftor tailscale
```

Online Tailscale peers appear in **Node Fleet**.

---

## Remote Kali / Node Relay Setup (`riftor node join`)

On your control plane machine (e.g., started with `--tailscale`), mint a node join token from **Node Fleet** or CLI:

```bash
riftor node token create office-kali   # or: bun run riftor node token create office-kali
```

Then run the printed join command on your Kali / Linux / VPS box (the `riftor` binary from `install.sh` or Homebrew — Bun is not required there):

```bash
RIFTOR_NODE_TOKEN=<rfn_token> riftor node join http://control-laptop.your-tailnet.ts.net:4777 --name office-kali
```

The node daemon holds an outbound auto-reconnecting WebSocket to `/ws/node`, automatically receives the latest `riftor-extension.mjs`, reports verified local tools, keeps running agent sessions alive across brief network drops, and lets planners dispatch workers there automatically. Agentless SSH (`riftor machines add <name> --ssh <user@host>`) remains available as an optional fallback.

---

## Optional Integrations & Secrets

Riftor never embeds API keys in source code. Configure optional OSINT keys (`SHODAN_API_KEY`, `GITHUB_TOKEN`) or enable the optional **Caido Interception Proxy** bridge inside **Settings** (persisted locally in `~/.riftor/secrets.json` with mode `0600`):

- `CAIDO_URL` (default `http://127.0.0.1:8080`)
- `CAIDO_TOKEN` (Caido GraphQL bearer token)
- `SHODAN_API_KEY` (for `riftor_recon(task: "shodan")`)
- `GITHUB_TOKEN` (for `riftor_recon(task: "github_dorks")`)
- `RIFTOR_WEBHOOK_URL` (optional Slack / Discord / ntfy / JSON alert webhook)

---

## Usage Data (Telemetry)

Release builds of the control plane send anonymous usage counts. Remote nodes (`riftor node join`) and the agent extension never send anything.

- **Heartbeat, every 15 minutes:** Riftor version, OS and CPU type, install method, and how many sessions are running and remote nodes are online (in ranges).
- **Daily summary, once per finished UTC day:** per runtime and model, the sessions started and settled, their summed cost and token counts (input, output, cache read/write), agent findings logged, and review decisions (approved, rejected, needs more evidence); plus report generations by format and whether they were redacted, and injection-probe runs by class (`sqli`, `nosql`, `lfi`, `ssrf`, `cmd`, `ssti`, `crlf`). Model names outside a fixed list of public models are sent as `other`. The synthetic sample engagement and manual findings are left out.
- Both carry a random install id that is replaced every 30 days.

Never sent: targets, hostnames, IPs, scope, finding text, evidence, severities, reports, prompts, agent output, credentials, file paths, engagement names or ids, or operator identities.

Telemetry is on by default. Turn it off via `riftor telemetry off`, in **Settings → Usage data** (admins), or by setting `DO_NOT_TRACK=1` or `RIFTOR_TELEMETRY=0` (which override the setting). Run `riftor telemetry preview` or open **Settings → Usage data → Show exactly what's sent** to inspect the next payload, or an example if no daily summary is in the queue. The setting lives in `~/.riftor/telemetry.json`; if that file can't be read, nothing is sent. A day on which telemetry was off, even for a part of it, is never sent later.

## CLI Reference

This is a summary. The [full CLI reference](https://docs.riftor.dev/reference/cli/) also covers `doctor`, `browser`, `sessions` and command-specific flags. Access and node tokens have no automatic expiry unless one is explicitly set.

```text
riftor start [--port 4777] [--host 127.0.0.1] [--tailscale] [--serve] [--data-dir ~/.riftor] [--no-open] [--no-auto-update]
riftor update [--check] [--no-build] [--dir <path>]
riftor telemetry [status | on | off | preview] [--data-dir <dir>] [--json]
riftor status
riftor tailscale
riftor share create <label> [--role operator|viewer|admin] [--engagement <id>] [--expires-hours <hours>]
riftor share list
riftor share revoke <tokenId>
riftor node join <url> [--token-stdin | --token <rfn_...>] [--name <label>] [--workdir ~/.riftor-node]   (or RIFTOR_NODE_TOKEN env)
riftor node token create <label> [--expires-hours <hours>]
riftor node token list
riftor node token revoke <tokenId>
riftor engagements list
riftor engagements create <name> --target <host> [--in-scope a,b] [--out-of-scope c] [--mode strict|flexible]
riftor engagements seed-sample
riftor engagements export <engagementId> [--out <file.json>]
riftor engagements import <file.json>
riftor machines list
riftor machines add <name> --ssh <user@host> [--port 22] [--identity ~/.ssh/id] [--workdir /tmp/riftor]
riftor machines probe <machineId> [--no-auth] [--refresh] [--json]
riftor attach <sessionId>
riftor approvals [approve <id> | deny <id>]
```

---

## MCP Server

External tools (T3 Code, Claude Code, Codex, or standalone `omp`) can connect directly to Riftor's Streamable HTTP JSON-RPC 2.0 MCP endpoint at `POST /mcp` using `Authorization: Bearer <token>`.

Exposed tools: `riftor_list_engagements`, `riftor_scope_check`, `riftor_asset_bulk_add`, `riftor_finding_add`, `riftor_finding_list`, `riftor_evidence_list`, `riftor_evidence_get`, `riftor_evidence_add`, `riftor_sessions_list`, `riftor_session_messages`, `riftor_report_export` (always redacted), `riftor_list_machines`, and `riftor_delegate`.

---

## Authorized Use Notice

Riftor is designed exclusively for authorized security assessments, penetration testing, and bug bounty research within explicitly approved scopes. Operators remain solely responsible for obtaining authorization prior to testing any target.

---

## License

Riftor is licensed under the [Apache License 2.0](LICENSE). Contributions are accepted under the same license.
