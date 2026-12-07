# Riftor product backlog

Notes from a historical source comparison (`ee560d4` vs NeuroSploit `e66ba3c`). The `v1.0.0` tracks (Mission Control, finding review, guided setup, activity timeline) and `v1.1.0` capabilities (archives, webhooks, budget guardrails, expanded `/mcp`, and standalone release packaging) have landed on `main`. See **Next · v1.2 backlog** below for upcoming work.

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

## Next · v1.2 backlog

### P0 · Release verification & field dogfooding

- [x] **Fix release asset upload without `.git` checkout.** Pass `--repo "${GITHUB_REPOSITORY}"` to `gh release view|create|upload` in `.github/workflows/release.yml` so the `publish` job succeeds after downloading workflow artifacts.
- [ ] **Publish standalone release tarballs & clean up old pre-release.** Re-run release packaging on the next patch/minor tag (`v1.1.1` or `v1.2.0`) so `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, and `SHA256SUMS.txt` attach cleanly to GitHub Releases; archive or delete the stale pre-monorepo `v5.0.0-alpha.0` pre-release.
- [ ] **Dogfood `v1.1` on a live authorized target.** Run `riftor start --tailscale` with a remote `riftor node join` Kali/Linux worker across Setup Wizard, OrchestrationMap delegation, approval gates, finding review, and HTML/PDF handoff, capturing real-world friction.

### P1 · Analyst workflow & guardrails

- [ ] **Assisted finding deduplication & receipt merging.** Surface likely duplicates (matching endpoint, CWE, or normalized title) in [FindingsView](packages/web/src/components/FindingsView.tsx) and let operators merge supporting evidence receipts into a canonical finding.
- [ ] **Active budget enforcement in runtime.** Wire `budgetUsd` into [SessionManager](packages/server/src/runtime/sessionManager.ts) / [EngagementOrchestrator](packages/server/src/runtime/orchestrator.ts) to pause or require explicit operator approval before starting new turns once an engagement hits its budget cap.
- [ ] **Remote node credential expiry diagnostics.** Extend local `pi` OAuth expiry inspection in [readiness.ts](packages/server/src/runtime/readiness.ts) to remote `riftor node join` daemons (`ctrl.probe`) so Kali/VPS nodes flag expired logins before launch.
- [ ] **Per-engagement notification routing & quiet controls.** Allow per-engagement webhook overrides and rate-limit/cooldown windows for chatty runs in [webhookNotifier.ts](packages/server/src/network/webhookNotifier.ts).

### P2 · CI hardening, maintainability & distribution

- [ ] **Headless Playwright E2E smoke suite in CI.** Automate the `#21` release matrix (desktop + 390px mobile, Paper Light + Warm Ink Dark, keyboard dialog focus/Escape, and `viewer` read-only enforcement) against the seeded sample engagement in `.github/workflows/ci.yml`.
- [ ] **Split large Mission Control components.** Decompose [OpsConsole](packages/web/src/components/OpsConsole.tsx) and [OrchestrationMap](packages/web/src/components/OrchestrationMap.tsx) into focused subcomponents for readability and conflict-free edits.
- [ ] **Package-manager distribution.** Add a Homebrew formula and/or `bunx`/npm installer wrapper fetching signed release tarballs.
