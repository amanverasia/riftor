---
title: Mission Control tour
description: The sections of the Mission Control web UI and what each one is for.
---

Mission Control is the web UI served by the control plane. Open the URL that `riftor start` prints. On a terminal the URL carries your token; when the output is piped or detached, paste the token from `~/.riftor/config.json` on the sign-in screen instead.

In **Settings → Appearance**, choose **Paper Light** (the default), **Warm Ink Dark**
or **Follow System**. The pressed button identifies your saved preference. With
**Follow System** selected, the colors change with your OS. The sidebar theme
button switches to the opposite colors and saves that choice. Select
**Follow System** again to resume automatic switching.

Mission Control, riftor.dev and docs.riftor.dev each remember their own theme.
Changing the theme on riftor.dev updates other open tabs of that site.

The sidebar groups the app into engagement views and infrastructure views.

## Keyboard and screen readers

- The **Engagement** selector is in the sidebar. If you have edit access, press
  `Enter` on the menu button beside it, then use `↑` and `↓` to move between
  the available actions. `Tab` leaves the menu.
- `Escape` closes one menu, drawer or dialog at a time and returns focus to its
  opener. For example, closing a dialog over the mobile navigation drawer
  leaves the drawer open.
- On a narrow screen, choosing a view in the navigation menu moves the focus to
  that view. Closing the menu without a choice returns it to the menu button.
- On a dashboard card, the title and **Transcript** are separate tab stops.
  Screen readers announce when the transcript is updating and how many entries
  it contains. Tab to **Session transcript** to read the text at your own pace.
- If your OS asks for reduced motion, the loading and connection indicators stand
  still. Their text tells you the status.

## Engagement views

| View | What it shows |
| --- | --- |
| **Dashboard** | The overview. An **Attention Queue** lists pending approvals, blocked sessions, disconnected workers, evidence integrity alerts and findings awaiting review, each with a reason and a link to the item. Cards below summarize sessions, coverage and finding review, and show live fleet health. |
| **Ops Console** | Live sessions and their transcripts, grouped and searchable, with Markdown rendering. A transcript opens at its newest messages; **Load earlier messages** at the top adds older ones, and search covers what is loaded. Send prompts, switch model or thinking level, and abort or stop a session. |
| **Browser** | The [Riftor Browser](/guides/browser/): a live mirror of the agent's headless Chromium, with interactive login and saved auth profiles. |
| **Activity** | A searchable timeline of what happened in the engagement. Filters are kept in the URL, so you can link to a view. |
| **Attack Surface** | The scope rules and the Asset Graph (root domains, subdomains, IPs, CIDRs, services, apps, endpoints, parameters) with coverage states `untested`, `in_progress`, `tested` and `out_of_scope`. |
| **Findings** | The searchable [review queue](/guides/findings-review/), side-by-side evidence comparison, duplicate detection and merge, and report preview and export. |
| **Methodology** | The 140-item OWASP and business-logic checklist, auto-ticked as agents work. |

## Infrastructure views

| View | What it shows |
| --- | --- |
| **Node Fleet** | Local and remote machines, their verified tools, readiness diagnostics and node join tokens. See [Remote nodes](/guides/remote-nodes/). |
| **Tailscale & Access** | Tailscale status and URLs, plus issuing and revoking [access tokens](/reference/access-rbac/). |
| **Settings** | Optional integrations ([Caido, Burp](/guides/burp-caido/)), OSINT keys, [webhooks](/guides/webhooks/) and [usage data](/reference/telemetry/). |

## Approvals

Approvals open in a drawer from anywhere in the app. Each shows the session, the host or command, and the choices: **Allow Once**, **Allow Host for Engagement** or **Deny**. The approval records which operator decided.

## Roles in the UI

The UI follows your token. A `viewer` token sees a `Viewer · read-only` indicator and no mutating controls. See [Access and RBAC](/reference/access-rbac/).

## Connection status

A status label at the bottom of the sidebar reads `Live`, `Connecting...`, `Reconnecting...` or `Disconnected`, so you can tell when the live stream drops. Hover over it to see when data last arrived.

The control plane sends a heartbeat every 15 seconds, even when nothing happens.
If Mission Control hears nothing for 40 seconds, for example after your laptop
wakes up, it opens a new connection and reloads the workspace. While the
connection is down, a banner says so and warns when what you see may be out of date.

After five unsuccessful automatic retries, the status changes to **Disconnected**.
**Reconnect now** starts another attempt, and so does your browser coming back
online. A network error does not remove the saved sign-in.

## When an action fails

If a change can't be saved, the reason appears next to the control you used, and
what you typed stays in place so you can try again. Buttons are disabled while
their request is running, so clicking twice doesn't repeat it.

When the server rejects the current token, Mission Control closes the private
views, removes that token from the browser and shows an empty sign-in form.
Changing the saved sign-in in another tab also hides the previous workspace.
See [Access and privacy troubleshooting](/guides/access-troubleshooting/).
