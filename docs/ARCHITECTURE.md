# Riftor Architecture

Riftor synthesizes three complementary patterns into a single TypeScript/Bun red-team control plane:

| Inspiration | Pattern Adopted in Riftor |
| --- | --- |
| **T3 Code** | Control Plane ↔ Agent Runtime boundary (`@riftor/contracts`, typed WS protocol, RPC adapters for `omp`/`pi`/ACP, injected extension/MCP tools, mobile-friendly approval UI). |
| **Herdr** | Multi-machine daemon mindset: local + SSH machine registry, capability probing, live `working`/`blocked`/`idle` session tracking, and terminal `riftor attach`. |
| **ARTEX** | Offensive security domain model: dual **Asset Graph + Exploration Graph**, `PreToolUse` scope & dangerous-command gates, noise profiles, nonce-framed untrusted outputs, and evidence receipts tied to findings. |

---

## Workspace Package Map

| Package | Path | Responsibility |
| --- | --- | --- |
| `@riftor/contracts` | `packages/contracts/` | Shared TypeScript types, WebSocket event protocol, default 67-item OWASP checklist, and boundary-anchored scope engine (`scopeMatcher.ts`). |
| `@riftor/extension` | `packages/extension/` | Single-file, zero-dependency ESM bundle (`dist/riftor-extension.mjs`) injected into `omp`/`pi` via `--no-extensions -e ...`. Registers 18 `riftor_*` tools (including `riftor_browser`, `riftor_dom_audit`, `riftor_probe`, `riftor_burp`, `riftor_machines` and `riftor_sessions`), role prompts, `tool_call` scope/danger guard, and `tool_result` auto-ticking. |
| `@riftor/server` | `packages/server/` | Control Plane daemon (`Bun.serve`), SQLite WAL persistence, SHA-256 evidence chain, `PiRpcClient`, `AcpClient`, `NodeHub` + `startRiftorNodeDaemon` (`/ws/node` relay), SSH fallback transport, `SessionManager`, `EngagementOrchestrator`, optional `CaidoClient`, and `/mcp` JSON-RPC 2.0 server. |
| `@riftor/cli` | `packages/cli/` | `riftor` CLI (`start`, `status`, `tailscale`, `share`, `node`, `engagements`, `machines`, `attach`, `approvals`). |
| `@riftor/web` | `packages/web/` | Vite + React 19 + Tailwind CSS v4 Mission Control SPA with T3-Code-style Paper Light (default) / Warm Ink Dark theme tokens. |

---

## Control Plane & Agent Runtime Boundary

```text
+---------------------------------------------------------------+
|                Web Mission Control / CLI / MCP                |
|         REST + WebSocket (/ws) + Streamable HTTP (/mcp)       |
+-------------------------------+-------------------------------+
                                |
+-------------------------------v-------------------------------+
|                    Riftor Control Plane                       |
|  - SQLite WAL (engagements, assets, exploration, findings,    |
|    evidence SHA-256 chain, methodology, sessions, approvals)  |
|  - SessionManager & EngagementOrchestrator                    |
|  - Security Policy, Scope Parser, Reports, Caido Client       |
+---------------+-------------------------------+---------------+
                | Local stdio (--mode rpc/acp)  | SSH + -R tunnel
+---------------v---------------+   +-----------v---------------+
|   Local Host (`mch_local`)    |   |   Remote Kali (`ssh`)     |
|   omp / pi --no-extensions    |   |   staged extension bundle |
|   -e riftor-extension.mjs     |   |   callback -> 127.0.0.1   |
+-------------------------------+   +---------------------------+
```

1. **Durable Extension Injection & Session Resume:** Every `omp` or `pi` session launches with `--mode rpc --session-dir <sessionDir> --no-extensions -e <riftor-extension.mjs>` (and appends `--continue` when resumed via `resumeSession`). User-global extensions never interfere, zero external npm dependencies are required in the bundle, and live sessions support dynamic model & thinking switching (`set_model` / `set_thinking_level`). Provider errors (`stopReason === "error"` / `errorMessage`) are persisted as `error` session messages and transition the session to `status: "error"`.
2. **Per-Session Scoped Tokens:** Each spawned session receives an ephemeral `RIFTOR_SESSION_TOKEN` bound strictly to `(sessionId, engagementId, machineId)`. Internal callbacks to `/api/engagements/:id/*` and `/api/agent/*` (`delegate`, `machines`, `sessions`) verify engagement ownership; operator-level mutations require an operator/admin token.
3. **Outbound WebSocket Node Relay (`/ws/node`) + Optional SSH Tunnel (`-R`):** Remote workers connect outbound via `riftor node join <url> --token <rfn_...>` (`NodeDaemon` ↔ `NodeHub`) over Tailscale or NAT — authenticating with SHA-256-hashed `node_tokens`, auto-downloading `riftor-extension.mjs`, verifying local binaries (`brokenTools`), and keeping local `omp`/`pi` RPC sessions alive across brief network drops. SSH `-R` reverse tunneling remains available for agentless hosts.

---

## Dual-Graph Data Model & Orchestration

Riftor stores two complementary structures in SQLite (`packages/server/src/db/database.ts`):

1. **Asset Graph (`assets`):** Deduplicated per `(engagement_id, kind, normalized_value)` with optional `parent_asset_id` links and `coverage_status` (`untested`, `in_progress`, `tested`, `out_of_scope`). Recon tools automatically ingest discovered subdomains after normalizing leading `*.` wildcard prefixes.
2. **Exploration Graph (`exploration_nodes`):** Tracks `goal`, `intent`, `fact`, `finding`, and `hint` nodes with status (`open`, `in_progress`, `completed`, `proven`, `blocked`), parent lineage, assigned session, and `anchor_asset_ids`.

`EngagementOrchestrator` supports:
- **Pipeline Scans (`quick`, `baseline`, `full`):** Spawns `recon`, chains `tester` on idle, and chains `analyst` to deduplicate findings and write reports — halting downstream phases and marking the goal/intent node `blocked` whenever an upstream phase ends with an error (`result.ok === false`).
- **Autonomous Goal Loop:** Spawns a `planner` session that inspects both graphs, creates `intent` nodes, and delegates parallel workers via `riftor_delegate` until `prove_goal`.

---

## Trust Boundaries & Guardrails

1. **Boundary-Anchored Scope Matching (`scopeMatcher.ts`):**
   - Strips scheme, userinfo, path, query, fragment, ports, and trailing dots (`normalizeHost`), plus leading `*.` wildcard prefixes (`stripWildcardPrefix`) before passing domains to recon CLIs.
   - Validates IPv4 octets (`0..255`) and CIDR prefix masks (`0..32`), and evaluates `outOfScope` rules **before** `inScope`.
   - Exempts well-known OSINT infrastructure (`crt.sh`, `api.certspotter.com`, `api.shodan.io`, `web.archive.org`, `proxy.golang.org`, etc.), strips heredocs, skips non-network Riftor metadata CLIs (`riftor_scope`, `riftor_asset`, `riftor_exploration`, etc.), skips bare-token checks inside local file utilities (`cat`, `jq`, `awk`), and ignores shell variables (`$HOST`) and local filenames (e.g. `scope.md`, `assets.raw`, `live.tsv`).
2. **Interactive Approval Bridge (`tool_call` -> `extension_ui_request`):**
   - When a `bash` command or `caido_*` sender hits an out-of-scope host, an unlisted host under `strict` scope, or matches dangerous command rules (`rm -rf`, `mkfs`/`dd`, `--flood`, `hping3`, high-rate `masscan`), the extension invokes `ctx.ui.confirm(...)`.
   - `SessionManager` intercepts the RPC `extension_ui_request`, transitions the session to `blocked`, persists an `ApprovalRequest` (including parsed target `host`), and broadcasts `approval.created` over WebSocket. Resolving the approval supports **Allow Once**, **Allow Host for Engagement** (updating `scope.inScope`), or **Deny**.
3. **Untrusted Output Nonce Framing:**
   - Responses from `riftor_http` and `riftor_recon` are wrapped in `<<<RIFTOR_UNTRUSTED_<nonce> source="...">>> ... <<<END_RIFTOR_UNTRUSTED_<nonce>>>>` delimiters (with collision sanitization), instructing the model to treat target output strictly as data.
4. **Tamper-Evident Evidence Chain:**
   - Every record inserted into `evidence` computes `sha256(JSON([prev_hash, id, engagementId, ..., createdAt]))` starting from `GENESIS`. `verifyEvidenceChain` recomputes every link to detect post-hoc edits.
5. **Secret Isolation:**
   - Operator tokens live in `<dataDir>/config.json` (`0600`) and external tokens (`CAIDO_TOKEN`, `SHODAN_API_KEY`, `GITHUB_TOKEN`) live in `<dataDir>/secrets.json` (`0600`) or environment variables — never hardcoded in source or exposed over REST.
6. **Tailscale Access Guard & Scoped RBAC:**
   - `--tailscale` sets `bindMode: "tailscale"` (`0.0.0.0`), enforcing `isTailscaleOrLoopbackIp` (`127.0.0.0/8`, `::1`, Tailscale CGNAT `100.64.0.0/10`, and ULA `fd7a:115c:a1e0::/48`) on every HTTP and WebSocket request, with optional `tailscale serve` HTTPS termination (`--serve` / `/api/tailscale/serve`).
   - Multi-user `access_tokens` store only SHA-256 token digests (`token_hash`) with `role` (`admin` / `operator` / `viewer`), optional `engagement_id` pinning, `expires_at`, and `revoked_at`. REST routes, WebSocket snapshots, and WS broadcasts filter by `principal.engagementId`, viewers are restricted to read-only requests, engagement-scoped tokens cannot call global `/mcp`, and token/machine/secret management requires `admin`.

## Burp Suite MCP Bridge

`riftor_burp` exposes the operator's Burp project to agents through Burp's MCP
server (PortSwigger's "Burp MCP Server" extension). The control plane speaks
both transports: Streamable HTTP (`POST /mcp`) is tried first, then HTTP+SSE
(`GET /sse` + `POST /message?sessionId=...`).

Configuration (`BURP_MCP_URL`, optional `BURP_MCP_TOKEN`, or the same keys in
`secrets.json`):

- Local Burp: `BURP_MCP_URL=http://127.0.0.1:9876`
- Burp on a worker host: tunnel the worker's MCP port to the control plane and
  point `BURP_MCP_URL` at the tunnel. With an SSH tunnel:
  `ssh -N -L 9876:127.0.0.1:9876 kali`, then `BURP_MCP_URL=http://127.0.0.1:9876`.

Every `riftor_burp` call is scope-checked before it leaves the control plane:
URLs, `Host:` headers and bare IPs inside the tool arguments are extracted and
evaluated against the engagement scope, so an SSRF-style monitor or an
out-of-scope host is rejected with HTTP 403.
