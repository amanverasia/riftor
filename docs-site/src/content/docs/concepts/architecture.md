---
title: Architecture
description: The control plane and agent runtime boundary, the dual-graph data model, and Riftor's trust boundaries.
---

Riftor is a TypeScript and Bun red-team control plane. It borrows three patterns:

| Inspiration | Pattern adopted |
| --- | --- |
| **T3 Code** | A control plane and agent runtime boundary: shared contracts, a typed WebSocket protocol, RPC adapters for `omp`, `pi` and ACP, injected extension and MCP tools, and a mobile-friendly approval UI. |
| **Herdr** | A multi-machine daemon mindset: a local and remote machine registry, capability probing, live `working`, `blocked` and `idle` session tracking, and the terminal clients `riftor tui` and `riftor attach`. |
| **ARTEX** | An offensive-security domain model: a dual Asset Graph and Exploration Graph, `PreToolUse` scope and dangerous-command gates, noise profiles, nonce-framed untrusted output, and evidence receipts tied to findings. |

## Packages

The repository is a Bun monorepo.

| Package | Responsibility |
| --- | --- |
| `@riftor/contracts` | Shared types, the WebSocket event protocol, the 140-item OWASP and business-logic checklist, and the boundary-anchored scope matcher. |
| `@riftor/extension` | The single-file, zero-dependency bundle `riftor-extension.mjs`, injected into `omp` and `pi` so remote machines need no `node_modules`. |
| `@riftor/server` | The control plane (`Bun.serve`), SQLite persistence, the evidence chain, the RPC and ACP clients, the node relay, the SSH fallback, session and orchestration management, reports and redaction, the Caido and Burp clients, and the `/mcp` server. |
| `@riftor/cli` | The `riftor` command. |
| `@riftor/web` | The Mission Control SPA (Vite, React 19, Tailwind CSS v4). |

## Control plane and runtime

```text
+---------------------------------------------------------------+
|                Web Mission Control / CLI / MCP                |
|         REST + WebSocket (/ws) + Streamable HTTP (/mcp)       |
+-------------------------------+-------------------------------+
                                |
+-------------------------------v-------------------------------+
|                    Riftor Control Plane                       |
|  SQLite WAL: engagements, assets, exploration, findings,      |
|  evidence chain, methodology, sessions, approvals             |
|  SessionManager, EngagementOrchestrator                       |
|  Security policy, scope parser, reports, Caido and Burp       |
+---------------+-------------------------------+---------------+
                | local stdio (rpc / acp)       | node relay or SSH
+---------------v---------------+   +-----------v---------------+
|   Local host                  |   |   Remote machine          |
|   omp / pi --no-extensions    |   |   riftor node join, or    |
|   -e riftor-extension.mjs     |   |   SSH with a -R tunnel    |
+-------------------------------+   +---------------------------+
```

Three decisions shape this:

1. **Durable extension injection.** Each session starts as `--mode rpc --session-dir <dir> --no-extensions -e <riftor-extension.mjs>`, with `--continue` when resumed. Global extensions never interfere, and live sessions can switch model and thinking level. See [Runtimes](/guides/runtimes/).
2. **Per-session scoped tokens.** Each session gets an ephemeral token bound to its session, engagement and machine. See [Access and RBAC](/reference/access-rbac/#session-tokens).
3. **Outbound node relay, optional SSH tunnel.** Remote workers connect out with `riftor node join` over a WebSocket at `/ws/node`, authenticating with hashed node tokens, and keep their local agent sessions alive across brief network drops. SSH with a reverse tunnel remains for agentless hosts. See [Remote nodes](/guides/remote-nodes/).

## Dual-graph data model

Riftor stores two structures in SQLite:

1. **Asset Graph.** Assets are deduplicated per engagement, kind and normalized value, with optional parent links. Kinds are `root_domain`, `subdomain`, `ip`, `cidr`, `service`, `app`, `endpoint` and `parameter`. Each has a coverage status: `untested`, `in_progress`, `tested` or `out_of_scope`. Recon ingests discovered subdomains after normalizing leading `*.` prefixes.
2. **Exploration Graph.** Nodes of kind `goal`, `intent`, `fact`, `finding` and `hint`, with a status (`open`, `in_progress`, `completed`, `proven`, `blocked`), parent lineage, an assigned session and anchor assets.

The orchestrator uses both:

- **Pipelines** have different stopping points. A completed pipeline does not necessarily include an analysis phase or produce a report. If an upstream phase ends in error, the downstream phases do not run and the goal is marked `blocked`.
- **Autonomous goal loop.** A `planner` session reads both graphs, creates `intent` nodes and delegates parallel workers with `riftor_delegate` until the goal is proven.

## Trust boundaries and guardrails

The [security model](/concepts/security-model/) explains what these controls protect and where their guarantees end.

1. **Scope matching.** Boundary-anchored, with exclusions evaluated first. See [Scope and approvals](/guides/scope-and-approvals/).
2. **Approval bridge.** When the extension finds an out-of-scope host, an unlisted host in strict mode or a dangerous command in a shell, Caido or probe call, it asks for confirmation (the network tools refuse such hosts outright). The session manager intercepts the request, marks the session `blocked`, stores an approval and broadcasts it. Resolving it allows once, allows the host for the engagement, or denies.
3. **Untrusted output framing.** Output from `riftor_http`, `riftor_recon`, `riftor_probe`, `riftor_browser` and `riftor_burp`, and evidence read back with `riftor_evidence`, is wrapped in `<<<RIFTOR_UNTRUSTED_<nonce> ...>>>` delimiters, with collision sanitization, so the model treats target content as data. [Agent tools](/reference/agent-tools/) marks each of these tools as untrusted.
4. **Evidence chain.** Each receipt is hashed together with the previous one. See [Evidence chain](/concepts/evidence-chain/).
5. **Secret isolation.** The operator token is in `config.json` and integration tokens are in `secrets.json` or the environment, both mode `0600`. They are never hardcoded and never returned over REST. See [Configuration files](/reference/configuration/).
6. **Network guard and RBAC.** With `--tailscale`, every HTTP and WebSocket request must come from loopback or a Tailscale address. Access tokens carry a role and an optional engagement pin, and all REST routes, WebSocket snapshots and broadcasts honor both. See [Access and RBAC](/reference/access-rbac/).

## Burp bridge

`riftor_burp` reaches the operator's Burp Suite through PortSwigger's Burp MCP Server extension. The control plane client tries Streamable HTTP first, then falls back to HTTP with SSE with a bounded endpoint discovery timeout. Agents use a restricted `/api/agent/burp/*` route set with their session token, and operators use `/api/burp/*`. See [Burp and Caido](/guides/burp-caido/).
