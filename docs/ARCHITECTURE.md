# Riftor Architecture

Riftor synthesizes three complementary patterns into a single TypeScript/Bun red-team control plane:

| Inspiration | Pattern Adopted in Riftor |
| --- | --- |
| **T3 Code** | Control Plane ↔ Agent Runtime boundary (`@riftor/contracts`, typed WS protocol, RPC adapters for `omp`/`pi`/ACP, injected extension/MCP tools, mobile-friendly approval UI). |
| **Herdr** | Multi-machine daemon mindset: a registry of local machines, remote nodes and SSH machines, capability probing, live `working`/`blocked`/`idle` session tracking, and the terminal clients `riftor tui` and `riftor attach`. |
| **ARTEX** | Offensive security domain model: dual **Asset Graph + Exploration Graph**, `PreToolUse` scope & dangerous-command gates, noise profiles, nonce-framed untrusted outputs, and evidence receipts tied to findings. |

---

## Workspace Package Map

| Package | Path | Responsibility |
| --- | --- | --- |
| `@riftor/contracts` | `packages/contracts/` | Shared TypeScript types, WebSocket event protocol, expanded 140-item OWASP & business-logic checklist, and boundary-anchored scope engine (`scopeMatcher.ts`). |
| `@riftor/extension` | `packages/extension/` | Single-file, zero-dependency ESM bundle (`dist/riftor-extension.mjs`) injected into `omp`/`pi` via `--no-extensions -e ...`. Registers 17 `riftor_*` tools (including `riftor_probe`, `riftor_burp`, `riftor_machines`, and `riftor_sessions`), role prompts, and the `tool_call` scope/danger guard. `riftor_recon`, `riftor_http` and `riftor_probe` tick their own methodology items, and only when they worked. |
| `@riftor/server` | `packages/server/` | Control Plane daemon (`Bun.serve`), SQLite WAL persistence, SHA-256 evidence chain, `PiRpcClient`, `AcpClient`, `NodeHub` + `startRiftorNodeDaemon` (`/ws/node` relay), SSH fallback transport, `SessionManager`, `EngagementOrchestrator`, optional `CaidoClient` & `BurpMcpClient`, and `/mcp` JSON-RPC 2.0 server. |
| `@riftor/cli` | `packages/cli/` | `riftor` CLI (`start`, `status`, `doctor`, `update`, `version`, `tailscale`, `share`, `node`, `engagements`, `machines`, `sessions`, `tui`, `attach`, `approvals`, `browser`, `telemetry`). |
| `@riftor/web` | `packages/web/` | Vite + React 19 + Tailwind CSS v4 Mission Control SPA with T3-Code-style Paper Light (default) / Warm Ink Dark theme tokens. |
| `@riftor/telemetry` | `infra/telemetry/` | Cloudflare Worker and D1 database that collect the opt-out anonymous usage data. |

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
                | Local stdio (--mode rpc/acp)  | /ws/node relay or SSH -R
+---------------v---------------+   +-----------v---------------+
|   Local Host (`mch_local`)    |   |   Remote Kali / Linux     |
|   omp / pi --no-extensions    |   |   `remote_daemon`: riftor |
|   -e riftor-extension.mjs     |   |   node join (omp, pi)     |
|                               |   |   `ssh`: staged bundle,   |
|                               |   |   callback -> 127.0.0.1   |
+-------------------------------+   +---------------------------+
```

1. **Durable Extension Injection & Session Resume:** Every `omp` or `pi` session launches with `--mode rpc --session-dir <sessionDir> --no-extensions -e <riftor-extension.mjs>` (and appends `--continue` when resumed via `resumeSession`). User-global extensions never interfere, zero external npm dependencies are required in the bundle, and live sessions support dynamic model & thinking switching (`set_model` / `set_thinking_level`). While an agent retries an overloaded provider or summarizes a conversation that got too long, the session says so and Riftor waits. A provider error that ends the turn (`stopReason === "error"` / `errorMessage`) is persisted as an `error` session message and moves the session to `status: "error"`.
2. **Per-Session Scoped Tokens:** Each spawned session receives an ephemeral `RIFTOR_SESSION_TOKEN` bound strictly to `(sessionId, engagementId, machineId)`. Internal callbacks to `/api/engagements/:id/*` and `/api/agent/*` (`delegate`, `machines`, `sessions`, `burp`, `browser`) verify engagement ownership; operator-level mutations require an operator/admin token.
3. **Outbound WebSocket Node Relay (`/ws/node`) + Optional SSH Tunnel (`-R`):** Remote workers connect outbound via `riftor node join <url>` with the join token from `RIFTOR_NODE_TOKEN`/`--token-stdin` (sent in the WebSocket handshake `Authorization` header, never the URL; the legacy `?token=` form is still accepted for older daemons) (`NodeDaemon` ↔ `NodeHub`) over Tailscale or NAT — authenticating with SHA-256-hashed `node_tokens`, auto-downloading `riftor-extension.mjs`, verifying local binaries (`brokenTools`), and keeping local `omp`/`pi` RPC sessions alive across brief network drops. A connection can be dead for a while before anyone notices, so the node numbers every frame that matters and keeps it until the control plane has confirmed it (`ctrl.received`). After a reconnect it sends the rest again, and the control plane skips what it has already handled, also after a restart (`node_runs`). SSH `-R` reverse tunneling remains available for agentless hosts.

---

## Dual-Graph Data Model & Orchestration

Riftor stores two complementary structures in SQLite (`packages/server/src/db/database.ts`):

1. **Asset Graph (`assets`):** Deduplicated per `(engagement_id, kind, normalized_value)` with optional `parent_asset_id` links and `coverage_status` (`untested`, `in_progress`, `tested`, `out_of_scope`). Recon tools automatically ingest discovered subdomains after normalizing leading `*.` wildcard prefixes.
2. **Exploration Graph (`exploration_nodes`):** Tracks `goal`, `intent`, `fact`, `finding`, and `hint` nodes with status (`open`, `in_progress`, `completed`, `proven`, `blocked`), parent lineage, assigned session, and `anchor_asset_ids`.

`EngagementOrchestrator` supports:
- **Pipeline Scans (`quick`, `baseline`, `full`):** `quick` runs `recon` only. `baseline` chains a `tester` when recon goes idle. `full` also chains an `analyst` that deduplicates findings and writes the report. An upstream phase that ends with an error (`result.ok === false`) halts the downstream phases and marks the goal/intent node `blocked`.
- **Autonomous Goal Loop:** Spawns a `planner` session that inspects both graphs, creates `intent` nodes, and delegates parallel workers via `riftor_delegate` until `prove_goal`.

---

## Trust Boundaries & Guardrails

1. **Boundary-Anchored Scope Matching (`scopeMatcher.ts`):**
   - Strips scheme, userinfo, path, query, fragment, ports, and trailing dots (`normalizeHost`), plus leading `*.` wildcard prefixes (`stripWildcardPrefix`) before passing domains to recon CLIs.
   - Validates IPv4 octets (`0..255`) and CIDR prefix masks (`0..32`), and evaluates `outOfScope` rules **before** `inScope`.
   - Exempts well-known OSINT infrastructure (`crt.sh`, `api.certspotter.com`, `api.shodan.io`, `web.archive.org`, `proxy.golang.org`, etc.), strips heredocs, skips non-network Riftor metadata CLIs (`riftor_scope`, `riftor_asset`, `riftor_exploration`, etc.), skips bare-token checks inside local file utilities (`cat`, `jq`, `awk`), and ignores shell variables (`$HOST`) and local filenames (e.g. `scope.md`, `assets.raw`, `live.tsv`).
2. **Interactive Approval Bridge (`tool_call` -> `extension_ui_request`):**
   - When a `bash` command or `caido_*` sender hits an out-of-scope host, an unlisted host under `strict` scope, or matches dangerous command rules (`rm -rf`, `mkfs`/`dd`, `--flood`, `hping3`, high-rate `masscan`), the extension invokes `ctx.ui.confirm(...)`.
   - Riftor's own network tools (`riftor_http`, `riftor_recon`, `riftor_probe`, `riftor_burp`, `riftor_browser`) refuse out-of-scope and strict-unlisted hosts outright with a `BLOCKED` error. They ask only for private, loopback or metadata hosts that are not explicitly in scope, or while the scope can't be loaded (`scope_unavailable`).
   - `SessionManager` intercepts the RPC `extension_ui_request`, transitions the session to `blocked`, persists an `ApprovalRequest` (including parsed target `host`), and broadcasts `approval.created` over WebSocket. Resolving the approval supports **Allow Once**, **Allow Host for Engagement** (updating `scope.inScope`), or **Deny**.
3. **Untrusted Output Nonce Framing:**
   - Responses from `riftor_http`, `riftor_recon`, `riftor_probe`, `riftor_browser` and `riftor_burp`, and evidence that agents read back with `riftor_evidence` (`list`, `read`), are wrapped in `<<<RIFTOR_UNTRUSTED_<nonce> source="...">>> ... <<<END_RIFTOR_UNTRUSTED_<nonce>>>>` delimiters (with collision sanitization), instructing the model to treat target output strictly as data.
4. **Tamper-Evident Evidence Chain:**
   - Every record inserted into `evidence` computes `sha256(JSON([prev_hash, id, engagementId, ..., createdAt]))` starting from `GENESIS`. `verifyEvidenceChain` recomputes every link to detect post-hoc edits.
5. **Secret Isolation:**
   - Operator tokens live in `<dataDir>/config.json` (`0600`) and external tokens (`CAIDO_TOKEN`, `SHODAN_API_KEY`, `GITHUB_TOKEN`) live in `<dataDir>/secrets.json` (`0600`) or environment variables — never hardcoded in source or exposed over REST.
6. **Tailscale Access Guard & Scoped RBAC:**
   - `--tailscale` sets `bindMode: "tailscale"` (`0.0.0.0`), enforcing `isTailscaleOrLoopbackIp` (`127.0.0.0/8`, `::1`, Tailscale CGNAT `100.64.0.0/10`, and ULA `fd7a:115c:a1e0::/48`) on every HTTP and WebSocket request, with optional `tailscale serve` HTTPS termination (`--serve` / `/api/tailscale/serve`).
   - Multi-user `access_tokens` store only SHA-256 token digests (`token_hash`) with `role` (`admin` / `operator` / `viewer`), optional `engagement_id` pinning, `expires_at`, and `revoked_at`. REST routes, WebSocket snapshots, and WS broadcasts filter by `principal.engagementId`, viewers are restricted to read-only requests, engagement-scoped tokens cannot call global `/mcp`, and token/machine/secret management requires `admin`.

---

## Burp Suite MCP Bridge

`riftor_burp` exposes the operator's Burp Suite project to agents through PortSwigger's "Burp MCP Server" extension. `BurpMcpClient` (`packages/server/src/burp/burpMcpClient.ts`) tries Streamable HTTP (`POST /mcp`) first and falls back to HTTP+SSE (`GET /sse` with a bounded `10s` endpoint discovery timeout, then `POST /message?sessionId=...`).

- **Configuration:** Set `BURP_MCP_URL` / `BURP_MCP_TOKEN` or persist them in `<dataDir>/secrets.json` via admin-only `PUT /api/secrets` (which updates `BurpMcpClient` live). `GET /api/secrets` exposes `burpMcpUrl` and `burpMcpTokenConfigured: boolean` without ever returning the raw token.
- **Local vs. Remote Burp:** For local Burp, use `BURP_MCP_URL=http://127.0.0.1:9876`. For Burp running on a remote worker, forward its MCP port to the control plane (`ssh -N -L 9876:127.0.0.1:9876 kali`) and point `BURP_MCP_URL` at the tunnel.
- **RBAC & Route Split:** Operator/UI clients call `/api/burp/status`, `/api/burp/tools`, and `POST /api/burp/call`; agent `RIFTOR_SESSION_TOKEN` callbacks are restricted to `/api/agent/burp/status`, `/api/agent/burp/tools`, and `POST /api/agent/burp/call`. `viewer` tokens receive `403` on tool execution, and engagement-pinned principals or session tokens cannot override `engagementId` (`403`).
- **Global Scope Enforcement & Nonce Framing:** Both the extension pre-check (`extractBurpTargets`) and control-plane enforcement (`burpCallTargets`) scan tool argument trees globally for all `http(s)://...` URLs, `Host:` headers, and IPv4 literals, evaluating every non-OSINT host against engagement scope via `evaluateScopeHost` without exempting loopback (`127.0.0.1` / `localhost` / `::1`). Tool call outputs returned to the agent are truncated and wrapped in `wrapUntrusted` nonce delimiters.
