# Riftor product backlog

Riftor is at **v1.14.0** (17 December 2026). [CHANGELOG.md](CHANGELOG.md) describes the changes since 1.11.0, and [GitHub Releases](https://github.com/amanverasia/riftor/releases) has the notes for every version. This file tracks what comes next. The finished roadmap stays below for reference.

## Next · Field dogfooding

- [ ] **Dogfood `v1.14.0` on a live authorized target.** Run a real engagement from start to finish with a remote worker, and file whatever gets in the way as GitHub issues. Cover at least:
  - installing with Homebrew or `install.sh` on the control plane and on a Kali or Linux worker, then `riftor doctor` and `riftor update`
  - `riftor start --tailscale`, with `--serve` for HTTPS, and teammates on `operator` and `viewer` tokens from `riftor share create`
  - a `riftor node join` worker through a Tailscale drop or a sleeping laptop: its sessions keep running, nothing gets lost, and Mission Control escalates only after the grace window
  - one SSH machine from `riftor machines add --ssh`
  - the guided setup and its readiness checks, a pipeline scan, and a planner that delegates workers with `riftor_delegate`
  - approval gates for scope, dangerous commands and the budget
  - the Riftor Browser (live mirror, interactive login, per-engagement auth profiles), the Burp MCP bridge and Caido
  - `riftor_probe` on a real parameter, then finding review, duplicate merging, and redacted HTML and PDF reports
  - archive export and import, webhook alerts, `GET /api/metrics` with `riftor start --log-requests`, and `riftor telemetry preview`

## Next · Terminal dashboard

`riftor tui` has its overview and agents windows. Its other windows link to Mission Control until they are built, one pull request each:

- [ ] **2 · findings**: the review queue with severities and review states, approving and rejecting findings, and their evidence.
- [ ] **3 · surface**: the scope rules, the Asset Graph with coverage, and the methodology checklist.
- [ ] **4 · fleet**: machines with their readiness checks, runtimes and sign-ins, and node tokens.
- [ ] **5 · log**: the activity timeline, searchable and filtered like Mission Control's.
- [ ] **6 · report**: report preview and export, redacted by default.

## Shipped

| Version | Date | Highlights |
| --- | --- | --- |
| 1.0.0 | 7 Dec 2026 | Mission Control with the attention queue, the finding review queue, guided setup and the activity timeline. |
| 1.1.0 | 7 Dec 2026 | Engagement archives, webhook alerts, budget warnings, a larger `/mcp` server and standalone release packaging. |
| 1.2.0 | 7 Dec 2026 | Duplicate detection and receipt merging, budget enforcement in the runtime, credential expiry checks on remote nodes, per-engagement webhook routing. |
| 1.3.0 | 7 Dec 2026 | Playwright smoke tests in CI, a Homebrew formula, and the `install.sh` and Node/Bun installers. |
| 1.4.0 | 8 Dec 2026 | Stricter scope matching, the Burp MCP bridge, the 140-item methodology, and the Riftor Browser with a live mirror, interactive login and auth profiles. |
| 1.5.0 | 8 Dec 2026 | `riftor_probe` for SQL, NoSQL, LFI, SSRF, command, SSTI and CRLF injection, safe by default. |
| 1.6.0 | 8 Dec 2026 | Anonymous usage data that is on by default and easy to turn off, and its collector. |
| 1.7.0 | 8 Dec 2026 | riftor.dev and docs.riftor.dev, hardening of scope, runtime, session tokens and redaction, the second version of the usage data, and `riftor telemetry`. |
| 1.8.0 | 9 Dec 2026 | `riftor update` updates standalone installs. |
| 1.9.0 | 9 Dec 2026 | Installer progress bar, Minimal and Full install profiles, and `riftor browser`. |
| 1.10.0 | 9 Dec 2026 | A security pass: cross-engagement checks, node and session tokens bound to their machine and session, scope enforced on the server, and redacted data for viewers. |
| 1.11.0 | 9 Dec 2026 | Redaction by object key, unscoped tokens for install-wide actions, and browser connections pinned to checked addresses. |
| 1.12.0 | 16 Dec 2026 | Fixes for agents, scans, nodes, SSH machines, approvals and reports. Evidence and message API changes. Apache 2.0 license. |
| 1.13.0 | 16 Dec 2026 | Homebrew installs that work, and downloads that retry. |
| 1.13.1 | 16 Dec 2026 | Usage data fixes, easier-to-read text and keyboard fixes, website fixes. |
| 1.14.0 | 17 Dec 2026 | `riftor tui` live terminal dashboard (overview and agents windows), shorter README and refreshed docs. |

## Done · First release roadmap

Notes from a source comparison of Riftor `3d33b90` with NeuroSploit `e66ba3c`. Every track below landed by `v1.3.0`.

### What the comparison showed (`3d33b90` baseline)

| Area | NeuroSploit | Riftor after the roadmap |
| --- | --- | --- |
| Architecture | A Rust assessment engine owns the run. The Node web console launches the CLI and streams events. | A TypeScript/Bun control plane manages `omp` and `pi` sessions locally, on remote nodes over an outbound relay, and over SSH. ACP sessions run locally and over SSH. |
| Planning and state | Persistent planner, specialist workers, dependency tracking, and resumable graph state. | Planner and worker roles, resumable sessions, Asset and Exploration graphs, and an OWASP checklist. |
| Evidence and review | Evidence provenance on findings, with a reason when a finding needs human review. | Findings link HTTP and Caido receipts with provenance metadata, side-by-side comparison, SHA-256 chain integrity, and independent human `reviewState`. |
| Operator experience | Guided setup and plan review, searchable run history, and collapsible transcripts. | Attention queue, guided setup wizard with readiness & expiry diagnostics, searchable activity timeline, grouped Ops transcripts, webhooks, and Tailnet RBAC. |
| Reports | HTML, PDF, Markdown, and SARIF with dedicated report redaction. | Default-on redacted Markdown, HackerOne, JSON, SARIF 2.1.0, self-contained HTML, and zero-dependency PDF 1.4 with in-UI preview. |

Riftor's fleet and shared engagement state give Mission Control a distinct job. It needs to make work across machines understandable to the next operator. The most relevant NeuroSploit patterns are the guided setup, the searchable work history, the finding evidence view, and the redaction layer.

### P0 · Mission Control overview

- [x] **Put the attention queue first.** Add an agenda directly below the engagement name and scope. Show pending approvals, blocked sessions, disconnected workers with affected sessions, evidence integrity alerts, and findings awaiting review as those states become available. Give each row a reason, elapsed time where known, and a link to the exact item.
- [x] **Make the overview cards answer a question.** Keep compact summaries for sessions, coverage, and finding review. Open the matching filtered list from each card. In the fleet, show machine state and the sessions affected by it. In progress, show coverage and methodology counts with their denominators and a link to what remains.
- [x] **Make status and actions clear on desktop and mobile.** Keep Riftor's Paper Light and Warm Ink themes. Use plain-language status labels, visible focus, and color that reinforces the label. Place the attention queue above fleet and coverage on small screens. Give pending, empty, reconnecting, and stale states their own messages. Expose approval and review actions according to the operator's role.

The landing layout should read in this order: engagement and scope, attention queue, work and coverage summaries, then fleet and recent activity. On a phone, someone should be able to open the exact item behind a pending approval or blocked session from the first screen.

Start with [DashboardView](packages/web/src/components/DashboardView.tsx), [App](packages/web/src/App.tsx), and [ApprovalDrawer](packages/web/src/components/ApprovalDrawer.tsx). The reference patterns are NeuroSploit's [dashboard and run history](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/web/public/index.html#L74-L139) and [live work tabs](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/web/public/index.html#L880-L932).

### P0 · Finding review and report handoff

- [x] **Make Findings a review queue.** Use search and filters for review state, severity, and asset. Open the selected finding from the overview or retain it while changing filters when it still matches. Use a list and detail panel on desktop and a dedicated detail view on mobile.
- [x] **Show the evidence next to the decision.** Display linked receipts with source, capture time, and originating session or machine when known. Support side-by-side comparison of existing captures on wide screens and stacked comparison on phones. Give the integrity indicator a clear label explaining that it covers the stored records.
- [x] **Record a human review decision.** Store the decision, rationale, reviewer, and time independently of severity, confidence, and remediation status. A finding can be reviewed and later fixed. Give findings awaiting review a visible state and carry the review decision and provenance into the report. Keep existing finding statuses accessible.
- [x] **Redact shared reports by default.** Use one redaction layer for Markdown, HackerOne, JSON, SARIF, HTML, and PDF. Use consistent placeholders for the same known secret across evidence excerpts, reproduction notes, and prose. Keep the original receipts intact. Add a preview that uses the same content as the export.
- [x] **Make the report ready for handoff.** Include an executive summary, scope and coverage, finding review decisions, and references to supporting receipts. Zero-dependency HTML and PDF handoff exports are now implemented alongside Markdown, HackerOne, JSON, and SARIF.

Start with [FindingsView](packages/web/src/components/FindingsView.tsx), the [finding and evidence contracts](packages/contracts/src/engagement.ts), and [report generators](packages/server/src/security/reports.ts). References include NeuroSploit's [evidence view](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/web/README.md#L19-L27), [review and report decisions](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/RELEASE.md), and [report redactor](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/neurosploit-rs/crates/harness/src/redact.rs).

### P1 · Guided setup and activity history

- [x] **Guide the first engagement.** Use a short sequence for scope, machine and runtime readiness, and final review. Reuse the existing machine probes. Show an actionable explanation for an offline node, unavailable runtime, or expired login before launch. Provide a sample engagement with synthetic evidence that demonstrates the review and export workflow.
- [x] **Make recent work searchable.** Add an engagement-scoped activity timeline with filters for session, machine, event type, and time. Show who or what produced each event. Link session, approval, and evidence events to their existing views. Keep the selected session and its history accessible when moving between Overview, Findings, and Ops Console.
- [x] **Improve the existing Ops transcript.** Build search and grouping around the collapsible tool messages already in Ops Console. Show a compact summary per group and expand individual details on demand. Surface the reason a session needs attention on the overview. Distinguish a disconnected machine from a provider authentication error so each points to the appropriate action.

Start with [OpsConsole](packages/web/src/components/OpsConsole.tsx), [MachinesView](packages/web/src/components/MachinesView.tsx), and the [CLI machine probes](packages/cli/src/index.ts). NeuroSploit's [wizard and transcript](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/web/README.md) are interaction references.

### How to tell if it helped

- [x] Walk the same sample engagement on desktop and phone, in both themes, as an operator and a viewer. Check keyboard navigation, deep links, the reconnecting state, and role-appropriate controls.
- [x] Verify that an operator can find a blocker, open the relevant record, review a finding from its receipts, and preview and download a redacted report. Verify that the evidence chain still passes after export.
- [x] Measure time to first successful session, time to locate and review a finding, and time to produce a shareable report. Use the same sample and record a baseline before the dashboard changes.

Riftor baseline `3d33b90` and NeuroSploit baseline `e66ba3c`. This is a source and documentation comparison. NeuroSploit's [benchmark notes](https://github.com/JoasASantos/NeuroSploit/blob/e66ba3c1aafb09d4b17b4a3ea103f13c0dfc38c9/BENCHMARK.md) describe a capability comparison rather than measured head-to-head performance.

### v1.1 · Archives, webhooks, guardrails, MCP & packaging

- [x] **Portable engagement archives.** Export and import chain-verified JSON archives (`GET /api/engagements/:id/archive`, `POST /api/engagements/import`, `riftor engagements export|import`, and Settings UI), preserving mixed `v1 + v2` SHA-256 chains across instances and cleanly remapping/rehashing on same-instance re-import.
- [x] **Out-of-band webhook alerts.** Dispatch Slack, Discord, ntfy, and generic JSON alerts for pending approvals, new Critical/High findings, offline workers, and budget breaches, with secret isolation in `~/.riftor/secrets.json` (`0600`) and `POST /api/notifications/test`.
- [x] **Budget guardrails in Mission Control.** Surface `Budget 80%+` warnings and `Budget Exceeded` critical alerts in the Attention Queue against engagement `budgetUsd`.
- [x] **Expanded `/mcp` server and bundle code-splitting.** Expand `/mcp` from 6 to 12 tools (enforcing `needs_review` and always-redacted report exports) and split secondary web views + `OrchestrationMap` via `React.lazy` / `Suspense`. Since v1.12.0 there are 13, with `riftor_evidence_get`.
- [x] **Standalone binary packaging & release workflow.** Add executable-adjacent asset resolution, `scripts/build-binaries.ts` (`bun run build:binary`), and `.github/workflows/release.yml` for Linux/macOS standalone tarballs.

### v1.2 · Analyst workflow, runtime guardrails & modular UI

- [x] **Fix release asset upload without `.git` checkout.** Pass `--repo "${GITHUB_REPOSITORY}"` to `gh release view|create|upload` in `.github/workflows/release.yml` so the `publish` job succeeds after downloading workflow artifacts.
- [x] **Assisted finding deduplication & receipt merging.** Surface likely duplicates (matching endpoint, CWE, or normalized title via `findCandidateDuplicates` and `GET /api/engagements/:id/findings/duplicates`) in [FindingsView](packages/web/src/components/FindingsView.tsx) and let operators transactionally merge supporting evidence receipts into a canonical finding (`POST /api/engagements/:id/findings/:findingId/merge`) without mutating stored `evidence` rows.
- [x] **Active budget enforcement in runtime.** Wire `budgetUsd` into [SessionManager](packages/server/src/runtime/sessionManager.ts) (`budget_limit` `ApprovalKind`, pre-turn spend check, single-turn operator override on approval) to pause turns awaiting explicit operator approval once an engagement hits its budget cap.
- [x] **Remote node credential expiry diagnostics.** Extend `pi` OAuth expiry inspection into `probeLocalMachine()` (`providerAuthStatus`) in [sshTransport.ts](packages/server/src/runtime/sshTransport.ts) and inspect it across `local`, `remote_daemon`, and `ssh` nodes during `POST /api/machines/:id/readiness` without exposing secrets.
- [x] **Per-engagement notification routing & quiet controls.** Allow per-engagement webhook URL, event-filter, and cooldown overrides plus global cooldown windows (`webhookCooldownSec` / `engagementWebhooks`) in [webhookNotifier.ts](packages/server/src/network/webhookNotifier.ts), [config.ts](packages/server/src/config.ts), and [SettingsView](packages/web/src/components/SettingsView.tsx).
- [x] **Split large Mission Control components.** Decompose [OpsConsole](packages/web/src/components/OpsConsole.tsx) into `packages/web/src/components/ops/*` and [OrchestrationMap](packages/web/src/components/OrchestrationMap.tsx) into `packages/web/src/components/orchestration/*` for readability and conflict-free edits.

### v1.3 · E2E CI & package-manager distribution

- [x] **Publish standalone release tarballs & clean up old pre-release.** Published `v1.2.0` standalone tarballs (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`) + `SHA256SUMS.txt` cleanly via `.github/workflows/release.yml` and removed the stale `v5.0.0-alpha.0` pre-release and tag.
- [x] **Headless Playwright E2E smoke suite in CI.** Automated the `#21` release matrix (`e2e/smoke.e2e.ts`: desktop + 390px mobile, Paper Light + Warm Ink Dark, keyboard dialog focus/Escape, and `viewer` read-only enforcement) against the seeded sample engagement with a dedicated `E2E Smoke` job in [.github/workflows/ci.yml](.github/workflows/ci.yml).
- [x] **Package-manager distribution.** Added Homebrew formula & generator (`Formula/riftor.rb`, `scripts/generate-homebrew-formula.ts`), checksum-verified POSIX `install.sh` and zero-dependency `scripts/riftor-install.mjs`, symlink-safe bundled asset resolution in [config.ts](packages/server/src/config.ts), and automated `riftor.rb` release uploads in [.github/workflows/release.yml](.github/workflows/release.yml).

### docs.riftor.dev

- [x] **Stand up `docs.riftor.dev`.** An Astro Starlight site in `docs-site/`, outside the Bun workspace like `site/`. It runs on Cloudflare Workers Static Assets with the `docs.riftor.dev` domain, deploys on every push to `main` that touches `docs-site/`, and has a build check in `.github/workflows/docs-site.yml`.
- [x] **Write the core pages.** Install, quickstart, CLI reference, Mission Control tour, remote nodes, runtimes, scope and approvals, the Riftor Browser and Burp, findings review, reports and redaction, RBAC and tokens, telemetry, and architecture. The docs are the source of truth, and the README is a short overview that links to them.
- [x] **Point riftor.dev at the docs.** The Docs links in the top nav, mobile nav and footer of [site/src/pages/index.astro](site/src/pages/index.astro) go to `https://docs.riftor.dev/...` instead of README anchors.
- [x] **Keep docs current.** `AGENTS.md` requires that user-facing CLI, API, or UI changes update the matching docs page in the same PR.

### Usage data and releases

- [x] **Build the private telemetry usage dashboard (#59).** Shipped the Cloudflare Access–protected private dashboard (`/v1/stats/dashboard`, PR #111) backed by hourly precomputed D1 snapshots (`0004_dashboard_snapshots.sql`). Aggregate telemetry remains permanently private (no public Stage 2/3 dashboard).
- [x] **Keep `Formula/riftor.rb` in step with releases.** The release workflow builds `riftor.rb` and attaches it to each release. After the release is published, a separate PR downloads it with `gh release download vX.Y.Z -p riftor.rb -D Formula --clobber` (see [CONTRIBUTING.md](CONTRIBUTING.md#releases)), and `.github/workflows/homebrew.yml` installs it on Linux and macOS.
