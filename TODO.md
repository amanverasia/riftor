# Riftor product backlog

Notes from a historical source comparison (`ee560d4` vs NeuroSploit `e66ba3c`). The `v1.0.0` tracks (Mission Control, finding review, guided setup, activity timeline), `v1.1.0` capabilities (archives, webhooks, budget guardrails, expanded `/mcp`, and standalone release packaging), `v1.2.0` capabilities (analyst workflow, runtime budget enforcement, remote credential diagnostics, webhook routing, and modular UI components), `v1.3.0` capabilities (Playwright E2E smoke CI and package-manager distribution), `v1.4.0` capabilities (hardened scope matching, RBAC-hardened Burp MCP bridge with a 140-item methodology catalog, and the unified lazy-provisioned Riftor Browser with live mirror, interactive login, and per-engagement auth profiles), `v1.5.0` capabilities (safe-by-default `riftor_probe` injection probing for SQL, NoSQL, LFI, SSRF, command, SSTI, and CRLF with class-specific oracles and negative controls), `v1.6.0` capabilities (opt-out anonymous usage telemetry with an informational first-run notice, 15-minute heartbeats, daily per-model rollups, and a private free-tier Cloudflare collector with edge rate limiting and a D1 write budget), and `v1.7.0` capabilities (live `riftor.dev` and `docs.riftor.dev` sites, scope/runtime/session-token/redaction hardening, CI and binary packaging hardening, Telemetry Rollup v2 with per-day token deltas and server-side `riftor_probe` counts, `get_session_stats` cost parsing and remote-node forwarding, and the `riftor telemetry` CLI) have landed on `main`. See **Next · Telemetry dashboard & field dogfooding** below for upcoming work.

## P0 · docs.riftor.dev documentation site

The **Docs** links on riftor.dev (top nav, mobile nav, and footer in [site/src/pages/index.astro](site/src/pages/index.astro)) point at GitHub README anchors (`#readme`, `#quickstart`, `#cli-reference`, and so on). Replace them with a proper docs site at `docs.riftor.dev`.

- [x] **Stand up `docs.riftor.dev`.** (Site, CI and config landed; live deploy pending review.) Add a docs site to the monorepo (for example Astro Starlight under `docs-site/`, outside the Bun workspace like `site/`). Serve it on Cloudflare Workers Static Assets with a `docs.riftor.dev` custom domain, and add a Workers Builds trigger that auto-deploys on push to `main`, matching `riftor-site`. Give it a CI build check like `.github/workflows/site.yml`.
- [x] **Write the core pages.** (Pages written; README trim still to do.) Cover install (Homebrew, `install.sh`, binaries), quickstart, CLI reference, Mission Control tour, remote nodes (`riftor node join`, Tailscale, SSH fallback), runtimes (`omp`, `pi`, ACP), scope and approvals, the Riftor Browser and Burp MCP bridge, findings review and report exports and redaction, RBAC and access tokens, telemetry and opt-out, and architecture (from [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)). Make docs the source of truth and trim the README to an overview that links to them.
- [x] **Point riftor.dev at the docs.** Swap the Docs nav and footer links in `site/` to `https://docs.riftor.dev/...` pages. Allow nothing new in the site CSP unless needed.
- [x] **Keep docs current.** Add a contributor rule to `AGENTS.md` that user-facing CLI, API, or UI changes update the matching docs page in the same PR.

## What the comparison showed (`ee560d4` baseline)

| Area | NeuroSploit | Riftor today |
| --- | --- | --- |
| Architecture | A Rust assessment engine owns the run. The Node web console launches the CLI and streams events. | A TypeScript/Bun control plane manages `omp`, `pi`, and ACP sessions locally and across machines via an outbound relay or SSH. |
| Planning and state | Persistent planner, specialist workers, dependency tracking, and resumable graph state. | Planner and worker roles, resumable sessions, Asset and Exploration graphs, and an OWASP checklist. |
| Evidence and review | Evidence provenance on findings, with a reason when a finding needs human review. | Findings link HTTP and Caido receipts with provenance metadata, side-by-side comparison, SHA-256 chain integrity, and independent human `reviewState`. |
| Operator experience | Guided setup and plan review, searchable run history, and collapsible transcripts. | Attention queue, guided setup wizard with readiness & expiry diagnostics, searchable activity timeline, grouped Ops transcripts, webhooks, and Tailnet RBAC. |
| Reports | HTML, PDF, Markdown, and SARIF with dedicated report redaction. | Default-on redacted Markdown, HackerOne, JSON, SARIF 2.1.0, self-contained HTML, and zero-dependency PDF 1.4 with in-UI preview. |

Riftor's fleet and shared engagement state give Mission Control a distinct job. It needs to make work across machines understandable to the next operator. The most relevant NeuroSploit patterns are the guided setup, the searchable work history, the finding evidence view, and the redaction layer.

## P0 · Mission Control overview

- [x] **Put the attention queue first.** Add an agenda directly below the engagement name and scope. Show pending approvals, blocked sessions, disconnected workers with affected sessions, evidence integrity alerts, and findings awaiting review as those states become available. Give each row a reason, elapsed time where known, and a link to the exact item.
- [x] **Make the overview cards answer a question.** Keep compact summaries for sessions, coverage, and finding review. Open the matching filtered list from each card. In the fleet, show machine state and the sessions affected by it. In progress, show coverage and methodology counts with their denominators and a link to what remains.
- [x] **Make status and actions clear on desktop and mobile.** Keep Riftor's Paper Light and Warm Ink themes. Use plain-language status labels, visible focus, and color that reinforces the label. Place the attention queue above fleet and coverage on small screens. Give pending, empty, reconnecting, and stale states their own messages. Expose approval and review actions according to the operator's role.

The landing layout should read in this order: engagement and scope, attention queue, work and coverage summaries, then fleet and recent activity. On a phone, someone should be able to open the exact item behind a pending approval or blocked session from the first screen.

Start with [DashboardView](packages/web/src/components/DashboardView.tsx), [App](packages/web/src/App.tsx), and [ApprovalDrawer](packages/web/src/components/ApprovalDrawer.tsx). The reference patterns are NeuroSploit's [dashboard and run history](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/web/public/index.html#L74-L139) and [live work tabs](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/web/public/index.html#L880-L932).

## P0 · Finding review and report handoff

- [x] **Make Findings a review queue.** Use search and filters for review state, severity, and asset. Open the selected finding from the overview or retain it while changing filters when it still matches. Use a list and detail panel on desktop and a dedicated detail view on mobile.
- [x] **Show the evidence next to the decision.** Display linked receipts with source, capture time, and originating session or machine when known. Support side-by-side comparison of existing captures on wide screens and stacked comparison on phones. Give the integrity indicator a clear label explaining that it covers the stored records.
- [x] **Record a human review decision.** Store the decision, rationale, reviewer, and time independently of severity, confidence, and remediation status. A finding can be reviewed and later fixed. Give findings awaiting review a visible state and carry the review decision and provenance into the report. Keep existing finding statuses accessible.
- [x] **Redact shared reports by default.** Use one redaction layer for Markdown, HackerOne, JSON, SARIF, HTML, and PDF. Use consistent placeholders for the same known secret across evidence excerpts, reproduction notes, and prose. Keep the original receipts intact. Add a preview that uses the same content as the export.
- [x] **Make the report ready for handoff.** Include an executive summary, scope and coverage, finding review decisions, and references to supporting receipts. Zero-dependency HTML and PDF handoff exports are now implemented alongside Markdown, HackerOne, JSON, and SARIF.

Start with [FindingsView](packages/web/src/components/FindingsView.tsx), the [finding and evidence contracts](packages/contracts/src/engagement.ts), and [report generators](packages/server/src/security/reports.ts). References include NeuroSploit's [evidence view](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/web/README.md#L19-L27), [review and report decisions](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/RELEASE.md), and [report redactor](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/neurosploit-rs/crates/harness/src/redact.rs).

## P1 · Guided setup and activity history

- [x] **Guide the first engagement.** Use a short sequence for scope, machine and runtime readiness, and final review. Reuse the existing machine probes. Show an actionable explanation for an offline node, unavailable runtime, or expired login before launch. Provide a sample engagement with synthetic evidence that demonstrates the review and export workflow.
- [x] **Make recent work searchable.** Add an engagement-scoped activity timeline with filters for session, machine, event type, and time. Show who or what produced each event. Link session, approval, and evidence events to their existing views. Keep the selected session and its history accessible when moving between Overview, Findings, and Ops Console.
- [x] **Improve the existing Ops transcript.** Build search and grouping around the collapsible tool messages already in Ops Console. Show a compact summary per group and expand individual details on demand. Surface the reason a session needs attention on the overview. Distinguish a disconnected machine from a provider authentication error so each points to the appropriate action.

Start with [OpsConsole](packages/web/src/components/OpsConsole.tsx), [MachinesView](packages/web/src/components/MachinesView.tsx), and the [CLI machine probes](packages/cli/src/index.ts). NeuroSploit's [wizard and transcript](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/web/README.md) are interaction references.

## How to tell if it helped

- [x] Walk the same sample engagement on desktop and phone, in both themes, as an operator and a viewer. Check keyboard navigation, deep links, the reconnecting state, and role-appropriate controls.
- [x] Verify that an operator can find a blocker, open the relevant record, review a finding from its receipts, and preview and download a redacted report. Verify that the evidence chain still passes after export.
- [x] Measure time to first successful session, time to locate and review a finding, and time to produce a shareable report. Use the same sample and record a baseline before the dashboard changes.

Riftor baseline `ee560d4` and NeuroSploit baseline `e66ba3c`. This is a source and documentation comparison. NeuroSploit's [benchmark notes](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/BENCHMARK.md) describe a capability comparison rather than measured head-to-head performance.

## v1.1 · Archives, webhooks, guardrails, MCP & packaging

- [x] **Portable engagement archives.** Export and import chain-verified JSON archives (`GET /api/engagements/:id/archive`, `POST /api/engagements/import`, `riftor engagements export|import`, and Settings UI), preserving mixed `v1 + v2` SHA-256 chains across instances and cleanly remapping/rehashing on same-instance re-import.
- [x] **Out-of-band webhook alerts.** Dispatch Slack, Discord, ntfy, and generic JSON alerts for pending approvals, new Critical/High findings, offline workers, and budget breaches, with secret isolation in `~/.riftor/secrets.json` (`0600`) and `POST /api/notifications/test`.
- [x] **Budget guardrails in Mission Control.** Surface `Budget 80%+` warnings and `Budget Exceeded` critical alerts in the Attention Queue against engagement `budgetUsd`.
- [x] **Expanded `/mcp` server and bundle code-splitting.** Expand `/mcp` from 6 to 12 tools (enforcing `needs_review` and always-redacted report exports) and split secondary web views + `OrchestrationMap` via `React.lazy` / `Suspense`.
- [x] **Standalone binary packaging & release workflow.** Add executable-adjacent asset resolution, `scripts/build-binaries.ts` (`bun run build:binary`), and `.github/workflows/release.yml` for Linux/macOS standalone tarballs.

## v1.2 · Analyst workflow, runtime guardrails & modular UI

- [x] **Fix release asset upload without `.git` checkout.** Pass `--repo "${GITHUB_REPOSITORY}"` to `gh release view|create|upload` in `.github/workflows/release.yml` so the `publish` job succeeds after downloading workflow artifacts.
- [x] **Assisted finding deduplication & receipt merging.** Surface likely duplicates (matching endpoint, CWE, or normalized title via `findCandidateDuplicates` and `GET /api/engagements/:id/findings/duplicates`) in [FindingsView](packages/web/src/components/FindingsView.tsx) and let operators transactionally merge supporting evidence receipts into a canonical finding (`POST /api/engagements/:id/findings/:findingId/merge`) without mutating stored `evidence` rows.
- [x] **Active budget enforcement in runtime.** Wire `budgetUsd` into [SessionManager](packages/server/src/runtime/sessionManager.ts) (`budget_limit` `ApprovalKind`, pre-turn spend check, single-turn operator override on approval) to pause turns awaiting explicit operator approval once an engagement hits its budget cap.
- [x] **Remote node credential expiry diagnostics.** Extend `pi` OAuth expiry inspection into `probeLocalMachine()` (`providerAuthStatus`) in [sshTransport.ts](packages/server/src/runtime/sshTransport.ts) and inspect it across `local`, `remote_daemon`, and `ssh` nodes during `POST /api/machines/:id/readiness` without exposing secrets.
- [x] **Per-engagement notification routing & quiet controls.** Allow per-engagement webhook URL, event-filter, and cooldown overrides plus global cooldown windows (`webhookCooldownSec` / `engagementWebhooks`) in [webhookNotifier.ts](packages/server/src/network/webhookNotifier.ts), [config.ts](packages/server/src/config.ts), and [SettingsView](packages/web/src/components/SettingsView.tsx).
- [x] **Split large Mission Control components.** Decompose [OpsConsole](packages/web/src/components/OpsConsole.tsx) into `packages/web/src/components/ops/*` and [OrchestrationMap](packages/web/src/components/OrchestrationMap.tsx) into `packages/web/src/components/orchestration/*` for readability and conflict-free edits.

## v1.3 · E2E CI & package-manager distribution

- [x] **Publish standalone release tarballs & clean up old pre-release.** Published `v1.2.0` standalone tarballs (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`) + `SHA256SUMS.txt` cleanly via `.github/workflows/release.yml` and removed the stale `v5.0.0-alpha.0` pre-release and tag.
- [x] **Headless Playwright E2E smoke suite in CI.** Automated the `#21` release matrix (`e2e/smoke.e2e.ts`: desktop + 390px mobile, Paper Light + Warm Ink Dark, keyboard dialog focus/Escape, and `viewer` read-only enforcement) against the seeded sample engagement with a dedicated `E2E Smoke` job in [.github/workflows/ci.yml](.github/workflows/ci.yml).
- [x] **Package-manager distribution.** Added Homebrew formula & generator (`Formula/riftor.rb`, `scripts/generate-homebrew-formula.ts`), checksum-verified POSIX `install.sh` and zero-dependency `scripts/riftor-install.mjs`, symlink-safe bundled asset resolution in [config.ts](packages/server/src/config.ts), and automated `riftor.rb` release uploads in [.github/workflows/release.yml](.github/workflows/release.yml).

## Next · Telemetry dashboard & field dogfooding

- [ ] **Build the telemetry usage dashboard (`riftor.dev` / #59).** Serve a public-ready telemetry dashboard from this repository via `infra/telemetry/` matching the live `riftor.dev` design, backed by cached precomputed JSON rather than live D1 queries per visit. Keep staged visibility in place: keep Stage 1 private behind `/v1/stats`; unlock Stage 2 (~50+ weekly active installs) with rounded live/weekly install counts, version adoption, and `omp`/`pi`/`ACP` split at weekly granularity with a ≥1-day delay while suppressing counts from `<5` installs (and update Settings/README disclosure + bump `TELEMETRY_NOTICE_VERSION`); unlock Stage 3 per-model quality only for models with `>=10` installs and `>=200` reviewed findings, labeled self-reported and unverified.
- [ ] **Dogfood `v1.7` on a live authorized target.** Run `riftor start --tailscale` with a remote `riftor node join` Kali/Linux worker across Setup Wizard, OrchestrationMap delegation, approval gates, the Riftor Browser (live mirror, interactive login, per-engagement auth profiles), Burp MCP bridge, `riftor_probe` injection probing, finding review, `riftor telemetry`, and HTML/PDF handoff, capturing real-world friction as GitHub issues.
- [ ] **Update `Formula/riftor.rb` on `main` after `v1.7.0` release assets publish.** Regenerate committed `Formula/riftor.rb` from the published `v1.7.0` `SHA256SUMS.txt` via `scripts/generate-homebrew-formula.ts` and sync `packages/server/src/packaging/distribution.test.ts` so `main` tracks the latest release checksums.
