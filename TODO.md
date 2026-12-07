# Riftor product backlog

Notes from a source comparison with NeuroSploit. The proposed order puts Mission Control and the finding review workflow in the same first release. Operators should be able to see what needs attention, open the evidence behind a finding, and hand off a redacted report.

## What the comparison showed

| Area | NeuroSploit | Riftor today |
| --- | --- | --- |
| Architecture | A Rust assessment engine owns the run. The Node web console launches the CLI and streams events. | A TypeScript/Bun control plane manages `omp`, `pi`, and ACP sessions locally and across machines via an outbound relay or SSH. |
| Planning and state | Persistent planner, specialist workers, dependency tracking, and resumable graph state. | Planner and worker roles, resumable sessions, Asset and Exploration graphs, and an OWASP checklist. |
| Evidence and review | Evidence provenance on findings, with a reason when a finding needs human review. | Findings already link HTTP and Caido receipts. The evidence chain verifies record integrity. The finding model stores confidence and status. |
| Operator experience | Guided setup and plan review, searchable run history, and collapsible transcripts. | Engagement overview, fleet health, active sessions, approvals, and engagement-scoped Tailnet access. |
| Reports | HTML, PDF, Markdown, and SARIF with dedicated report redaction. | Markdown, HackerOne, JSON, and SARIF. The Markdown report shows severity totals and lists findings together with their status. |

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
