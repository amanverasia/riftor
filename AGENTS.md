# AGENTS.md

Guidance for coding agents and contributors working in `amanverasia/riftor`.

## Project Overview

Riftor is a TypeScript + Bun monorepo (`bun >= 1.4.2`) providing a multi-machine red-team agent harness and Mission Control UI. It uses SQLite (`bun:sqlite` in WAL mode — no Docker or Postgres required) and a Vite + React 19 + Tailwind CSS v4 web frontend.

Read these alongside this file before making architectural changes:
- `docs/ARCHITECTURE.md` — control-plane/runtime boundary, dual-graph model, and trust boundaries
- `TODO.md` — product backlog: the next work, what each release shipped, and the finished `P0` / `P1` roadmap with its verification criteria
- `docs-site/src/content/docs/` ([docs.riftor.dev](https://docs.riftor.dev)) — user-facing behavior: install, CLI, remote nodes and Tailscale, scope and approvals, integrations, API. `README.md` is a short overview that links there.

## Workspace Package Map

| Package | Path | Responsibility |
| --- | --- | --- |
| `@riftor/contracts` | `packages/contracts/` | Shared TypeScript types (`engagement.ts`, `session.ts`, `protocol.ts`, `access.ts`, `approval.ts`, `machine.ts`, `nodeProtocol.ts`), 140-item OWASP & business-logic methodology checklist, and boundary-anchored scope matcher (`scopeMatcher.ts`). |
| `@riftor/extension` | `packages/extension/` | Single-file, **zero-dependency** ESM bundle (`dist/riftor-extension.mjs`) injected into `omp`/`pi` via `--no-extensions -e ...`. |
| `@riftor/server` | `packages/server/` | `Bun.serve` Control Plane, HTTP routes by area in `api/routes/` (authentication and role checks stay in `api/routes.ts`), SQLite WAL persistence & SHA-256 evidence chain (`db/`), `PiRpcClient`, `AcpClient`, `NodeHub` and the node daemon (`startRiftorNodeDaemon`), SSH fallback, `SessionManager`, `EngagementOrchestrator`, report & redaction engine (`security/`), Riftor Browser (`browser/`), Caido and Burp MCP clients, usage data (`telemetry/`), and `/mcp` JSON-RPC 2.0 server. |
| `@riftor/cli` | `packages/cli/` | `riftor` CLI (`start`, `status`, `doctor`, `update`, `version`, `tailscale`, `share`, `node`, `engagements`, `machines`, `sessions`, `tui`, `attach`, `approvals`, `browser`, `telemetry`). |
| `@riftor/web` | `packages/web/` | Vite + React 19 + Tailwind CSS v4 Mission Control SPA (`src/App.tsx`, `src/components/`, `src/lib/`). |
| `@riftor/telemetry` | `infra/telemetry/` | Cloudflare Worker and D1 migrations for the opt-out usage collector. It has a separate Bun lockfile for Wrangler. The root checks include its types and tests. |

## Verification Commands

Run these before committing or opening a PR:

```bash
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run build
bun run test          # isolated bun test with a temporary HOME
```

Useful dev/runtime commands:

```bash
bun run dev           # Run server + Vite web UI concurrently
bun run riftor start  # Start built control plane locally
```

## Architecture Invariants & Non-Negotiable Rules

1. **Zero-dependency extension bundle:**
   - Never add third-party runtime npm dependencies to `packages/extension`. Everything inside `packages/extension` must compile cleanly into a single self-contained `dist/riftor-extension.mjs` so remote nodes and `omp`/`pi` launches require no `node_modules`.

2. **Tamper-evident SHA-256 evidence chain:**
   - `computeEvidenceSha256` and `EvidenceChain` (`packages/server/src/db/evidenceChain.ts`) guarantee stored evidence integrity per engagement.
   - **Never** mutate stored `evidence` or `findings` rows during report generation or redaction.
   - Any new columns added to `evidence` (such as provenance metadata) must preserve backwards compatibility with existing SQLite databases via versioned hashing (`hash_version = 1` or `NULL` verifies the legacy 14-element canonical JSON tuple; `hash_version = 2` hashes the extended tuple for new rows). Always test mixed `v1 + v2` chains.

3. **Idempotent SQLite migrations:**
   - Keep `migrateSchema` (`packages/server/src/db/database.ts`) safe to re-run against existing databases using `CREATE TABLE IF NOT EXISTS` and `PRAGMA table_info(<table>)` column checks before any `ALTER TABLE ... ADD COLUMN`.

4. **RBAC, secrets, and trust boundaries:**
   - **`viewer` role:** Strictly read-only (`GET` requests + `POST /api/engagements/:id/scope/check`). Viewers must receive HTTP `403` on mutations and on unredacted report requests (`?redacted=false`). In the web UI, **hide** mutating controls for `viewer` tokens and display a clear `Viewer · read-only` indicator.
   - **Session tokens (`sessionCtx`):** Scoped strictly to their engagement, cannot access global `/mcp`, and **must not** be allowed to self-approve findings (agent-created findings always default to `reviewState: "needs_review"` server-side).
   - **Request bodies:** Read them with `readBody` (`packages/server/src/api/requestBody.ts`) and list every field. Never call `req.json()` in a route, because an unchecked value can reach a safety decision.
   - **No real secrets in code or tests:** Never hardcode real credentials or expose `~/.riftor/secrets.json` / `config.json` values over REST. Synthetic fixtures and sample engagements must use obviously fake, non-live placeholders.
   - **Nonce framing:** Target output returned to agents via `riftor_http`, `riftor_recon`, `riftor_probe`, `riftor_browser`, `riftor_burp` and `riftor_evidence` (`list` and `read`) must remain wrapped in untrusted nonce delimiters.
   - **Auth bootstrap:** Preserve `#token=` / `?token=` extraction in `bootstrapTokenFromUrl()` (`packages/web/src/api.ts`). If persisting navigation query params, strip only `token` rather than discarding unrelated query parameters.

5. **UI, theme, and layout conventions:**
   - Preserve **Paper Light** (default) and **Warm Ink Dark** CSS variables in `packages/web/src/index.css` (`bg-canvas`, `bg-surface`, `bg-sidebar`, `border-border`, `text-ink`, `text-ink-2`, `text-ink-muted`, `text-accent`, `text-warn`, `text-danger`, `text-info`). Labels on solid buttons use `text-accent-fg`, `text-danger-fg` or `text-warn-fg`, not white. Do not introduce hardcoded hex colors for UI chrome.
   - Always pair status indicator dots with plain-language text labels, keep `:focus-visible` outlines visible, and support `Escape` dismissal on drawers and modals.
   - Guard flex/grid panels and `<pre>` blocks with `min-w-0`, `overflow-hidden`, and `break-words` so mobile layouts never horizontally overflow.

## Website (`site/`)

- `site/` is the riftor.dev Astro site. It uses npm, not Bun, and sits outside the Bun workspace. CI is `.github/workflows/site.yml`.
- **Deploys are automatic:** Cloudflare Workers Builds deploys Worker `riftor-site` on every push to `main` that touches `site/*`, `install.sh` or the root `package.json`. Nothing to run after merging. `cd site && npm run deploy` is only a manual fallback.
- **Cloudflare Web Analytics is allowed.** Keep `https://static.cloudflareinsights.com` in `script-src` and `https://cloudflareinsights.com` in `connect-src` in `site/public/_headers`.

## Documentation site (`docs-site/`)

- `docs-site/` is the docs.riftor.dev Astro Starlight site. It uses npm, not Bun, and sits outside the Bun workspace. Pages are Markdown in `docs-site/src/content/docs/`; the sidebar lives in `docs-site/astro.config.mjs`. CI is `.github/workflows/docs-site.yml`, and the build fails on broken internal links.
- **User-facing CLI, API, or UI changes must update the matching docs.riftor.dev page in `docs-site/` in the same PR.**
- **Deploys are automatic:** Cloudflare Workers Builds deploys Worker `riftor-docs` on every push to `main` that touches `docs-site/*`. Nothing to run after merging. `cd docs-site && npm run deploy` is only a manual fallback.
- Keep `https://static.cloudflareinsights.com` in `script-src` and `https://cloudflareinsights.com` in `connect-src` in `docs-site/public/_headers`. Both Astro projects are excluded from root Bun test discovery and run their own npm checks.

## Parallel Collaboration Guidelines

Check open GitHub issues and labels in `amanverasia/riftor` before picking up work (all `P0`/`P1` Mission Control and Finding Review tracks from `TODO.md` have landed on `main`). When starting parallel workstreams, read each issue's **Handoff Status & Conflict Boundaries** and **Locked-In Decisions** sections so concurrent branches stay conflict-free.

### Test Placement for Parallel Branches
- Prefer adding unit and route tests for new features in **dedicated `*.test.ts` files** (e.g., `sampleEngagement.test.ts`, `findingsReview.test.ts`, `evidenceChain.test.ts`, `redact.test.ts`, `reports.test.ts`, `htmlPdfReports.test.ts`, `attentionQueue.test.ts`, `approvalAttribution.test.ts`, `credentialExpiry.test.ts`) instead of editing `packages/server/src/api/server.test.ts`, to avoid merge conflicts across concurrent PRs.

### Key Locked-In Product Decisions
- **Human finding review (`Finding.reviewState`):** Four states (`needs_review`, `approved`, `rejected`, `needs_more_evidence`), stored and updated independently of remediation `FindingStatus` (`open`, `confirmed`, `duplicate`, `wontfix`, `fixed`, `accepted`). Agent findings default to `needs_review`; manual operator/admin findings default to `approved`.
- **Report redaction:** Shared deterministic per-report placeholder redactor (`[REDACTED_*_N]`) across Markdown, HackerOne, JSON, SARIF, HTML, and PDF exports, enabled by default (`?redacted=true`), scrubbing auth headers, cookies, JWTs, API/cloud keys, PEM private keys, and local operator filesystem paths (`/Users/...`, `/home/...`, `C:\Users\...`). Unredacted opt-out (`?redacted=false`) is restricted to `admin`/`operator` with explicit UI confirmation (`403` for `viewer`).
- **Report inclusion:** Export non-rejected findings by default with visible review-state badges plus an `"Approved only"` toggle (HackerOne & SARIF always exclude `rejected`).
- **Remote node disconnects:** Keep remote `omp`/`pi` sessions alive across brief network/Tailscale drops. Surface a `machine_offline` warning immediately on disconnect, auto-clear if the node reconnects promptly, and escalate only after the grace window (`60s` default).
