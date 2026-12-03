# Riftor

**Multi-machine red-team agent harness and mission control.**

Riftor combines multi-machine agent orchestration (inspired by [T3 Code](https://github.com/pingdotgg/t3code) and [Herdr](https://github.com/herdrdev/herdr)) with a structured offensive security engine (inspired by [ARTEX](https://github.com/BaaRai/ARTEX)). It drives your existing **`omp`**, **`pi`**, and **ACP** agents locally and over SSH from one Mission Control UI and CLI daemon — sharing a single engagement scope, Asset & Exploration graphs, OWASP methodology tracker, Caido proxy history, and tamper-evident SHA-256 evidence vault.

---

## Core Capabilities

- **Multi-Machine Control Plane:** Run agents on your local workstation and remote SSH Kali boxes simultaneously. Riftor probes remote toolchains (`omp`, `pi`, `nmap`, `subfinder`, `nuclei`, `ffuf`, `httpx`, etc.), stages a single zero-dependency extension bundle (`riftor-extension.mjs`) over SSH, and connects remote agents back via encrypted SSH `-R` reverse tunnels.
- **Interactive Ops + Autonomous Pipelines:** Chat/steer live `operator`, `planner`, `recon`, `tester`, and `analyst` sessions via Web UI or `riftor attach`, with Markdown + code-block rendering, durable `--session-dir` **Session Resume**, live model/thinking switching, explicit provider error surfacing, wildcard (`*.`) target normalization, and automated failure halting on `quick` / `baseline` / `full` pipelines.
- **Tailscale Remote & Multi-User RBAC:** Expose Mission Control strictly to your Tailnet (`--tailscale`, with optional `--serve` HTTPS) and issue scoped multi-user access tokens (`admin` / `operator` / `viewer`, optional engagement restriction & expiry) from the CLI or **Tailscale & Access** tab.
- **Hard Scope & Dangerous Command Gates:** Boundary-anchored host/wildcard/CIDR matching intercepts both `bash` commands and `caido_*` senders before execution. Out-of-scope, strict unlisted hosts, and destructive/flood commands pause and surface interactive Approval Cards in Mission Control (and `riftor approvals`).
- **Dual-Graph Asset & Exploration Tracking:** Shared **Asset Graph** (`root_domain`, `subdomain`, `ip`, `cidr`, `service`, `app`, `endpoint`, `parameter`) with coverage states (`untested`, `in_progress`, `tested`, `out_of_scope`) + per-engagement **Exploration Graph** (`goal`, `intent`, `fact`, `finding`, `hint`).
- **Evidence Receipts & Reports:** Every HTTP exchange, Caido request, and PoC artifact is linked into a SHA-256 hash chain per engagement (`verifyEvidenceChain`). Export reports as **Markdown**, **HackerOne**, **JSON**, or **SARIF 2.1.0**.
- **Zero Docker / Postgres Required:** Built with TypeScript + Bun + SQLite (`bun:sqlite` WAL).

---

## Quickstart

Requirements:
- [Bun](https://bun.sh) (`>= 1.3`)
- At least one supported agent CLI installed and authenticated (`omp` and/or `pi`)

```bash
bun install
bun run build
bun run riftor start
```

`riftor start` boots the Control Plane on `http://127.0.0.1:4777`, generates a private operator token in `~/.riftor/config.json` (`0600`), probes local tools/providers, and prints your tokenized Mission Control URL:

```text
Local URL: http://127.0.0.1:4777/#token=<operator-token>
```

The Web UI strips the `#token=` fragment immediately via `history.replaceState` after saving it locally.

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

Online Tailscale peers also appear inside the **Machines** tab with one-click `+ Add SSH` worker prefill.

---

## Remote Kali / VPS Setup

Add any SSH host with key-based (`BatchMode=yes`) SSH access:

```bash
bun run riftor machines add kali-vps --ssh kali@10.0.0.25 --workdir /tmp/riftor
```

Or add it directly from the **Machines** tab in Mission Control. Once online, you can spawn `recon`, `tester`, or `analyst` sessions directly on that host or let `riftor_delegate` / Scan Pipelines auto-select an online Kali machine.

---

## Caido Integration & Secrets

Riftor never embeds API keys in source code. Configure optional integrations either via environment variables or the Mission Control **Caido Proxy** tab (persisted locally in `~/.riftor/secrets.json` with mode `0600`):

- `CAIDO_URL` (default `http://127.0.0.1:8080`)
- `CAIDO_TOKEN` (Caido GraphQL bearer token)
- `SHODAN_API_KEY` (for `riftor_recon(task: "shodan")`)
- `GITHUB_TOKEN` (for `riftor_recon(task: "github_dorks")`)

---

## CLI Reference

```text
riftor start [--port 4777] [--host 127.0.0.1] [--tailscale] [--serve] [--data-dir ~/.riftor] [--no-open]
riftor status
riftor tailscale
riftor share create <label> [--role operator|viewer|admin] [--engagement <id>] [--expires-hours 24]
riftor share list
riftor share revoke <tokenId>
riftor engagements list
riftor engagements create <name> --target <host> [--in-scope a,b] [--out-of-scope c] [--mode strict|flexible]
riftor machines list
riftor machines add <name> --ssh <user@host> [--port 22] [--identity ~/.ssh/id] [--workdir /tmp/riftor]
riftor machines probe <machineId>
riftor attach <sessionId>
riftor approvals [approve <id> | deny <id>]
```

---

## MCP Server

External tools (T3 Code, Claude Code, Codex, or standalone `omp`) can connect directly to Riftor's Streamable HTTP JSON-RPC 2.0 MCP endpoint at `POST /mcp` using `Authorization: Bearer <token>`.

Exposed tools: `riftor_list_engagements`, `riftor_scope_check`, `riftor_asset_bulk_add`, `riftor_finding_add`, `riftor_list_machines`, and `riftor_delegate`.

---

## Authorized Use Notice

Riftor is designed exclusively for authorized security assessments, penetration testing, and bug bounty research within explicitly approved scopes. Operators remain solely responsible for obtaining authorization prior to testing any target.
