---
title: Terminal dashboard
description: Watch your agents and answer approvals from the terminal with riftor tui.
---

`riftor tui` shows a live dashboard in your terminal. It is another way into the same control plane as [Mission Control](/guides/mission-control/), for when you work in SSH or tmux, or want the approvals next to your own shell. Both can be open at once.

```text
riftor tui [--engagement <id>]
```

It takes the same [connection flags](/reference/cli/#connection-flags) as the other commands. It opens the engagement you name with `--engagement`, or else the first one your token can see. Press `e` to switch.

The terminal needs to be at least 60 columns wide and 14 rows high. The dashboard uses your terminal's own colours, so it suits light and dark themes.

## Windows

Like tmux, the dashboard has numbered windows. The bar at the bottom lists them, and the number keys switch between them.

| Key | Window | What it shows |
| --- | --- | --- |
| `0` | **overview** | Everything that needs you, in the same order as the web app's Attention Queue: evidence integrity alerts, approvals, failed and blocked sessions, dropped nodes, findings to review and the budget. The selected approval shows its host or command. Next to it: the agents, the current goal, the fleet, coverage and recent activity. |
| `1` | **agents** | Up to four sessions side by side, each with its live transcript, and the session list. On a wide terminal you get a 2×2 grid. A session that waits for an approval shows it at the bottom of its pane. |
| `2`–`6` | findings, surface, fleet, log, report | Not in the terminal yet. Each shows a summary and a link to the matching view in Mission Control. |

The status line at the top shows the engagement and its scope, the machines, the spend against the budget, the number of pending approvals, your sign-in and the connection.

## Keys

Press `?` for this list in the terminal.

| Key | Action |
| --- | --- |
| `0`–`6`, `[`, `]` | Switch windows. |
| `e` | Switch engagement. |
| `↑` `↓` or `j` `k` | Move in a list. |
| `Enter` | Open what is selected. A session opens in the agents window. Other items show their Mission Control link. |
| `Tab` | Overview: switch between the needs list and the agent list. Agents window: next pane. `Shift+Tab` goes back. |
| `a` | Allow once. For a question from the agent, answer it. |
| `h` | Allow the host for the engagement. It is added to the engagement's scope. |
| `d` | Deny. For a question from the agent, cancel it. |
| `s` | Send a prompt to the focused session, or steer it while it works. |
| `c` | Cancel the running turn. The session stays open. |
| `x` | Stop the session and the commands it runs. Asks first: press `y`. |
| `R` | Resume a stopped, failed or settled session. |
| `z` | Zoom the focused pane to the whole screen, and back. |
| `PgUp` `PgDn`, `Home` `End` | Scroll the transcript. `End` follows it again. |
| `Ctrl+L` | Draw the screen again. |
| `q`, `Ctrl+C` | Quit. |

When you type a prompt or an answer, `Enter` sends it, `Alt+Enter` starts a new line, `Ctrl+U` clears it and `Esc` cancels. You can paste into it, and a line break in pasted text doesn't send it. Anywhere else, pasted text is ignored, so it can't answer an approval by accident.

## Read-only tokens

With a `viewer` token, the status line says `read-only`. The dashboard shows everything, but no keys that change anything. See [Access and RBAC](/reference/access-rbac/).

## Connection

The dashboard sends your token in a request header, never in the URL. It follows the engagement over the same live connection as Mission Control. If it hears nothing for 40 seconds, for example after your laptop wakes up, it opens a new connection and loads what it missed.

When a remote node drops, its sessions say so. The agents keep running on the node, and Riftor waits for the node to reconnect. See [Remote nodes](/guides/remote-nodes/#network-drops).

If the control plane rejects your token because it was revoked or expired, the status line reads `signed out`. Quit and start again with a valid token.

`riftor tui` needs an interactive terminal. In scripts, use `riftor status`, `riftor sessions list` or `riftor approvals`.
