---
title: Engagements and sessions
description: Create, edit, pause and delete engagements, and start, steer, finish and resume agent sessions.
---

An **engagement** holds everything about one assessment: scope, assets, findings, evidence and sessions. A **session** is one agent working in an engagement.

## Manage engagements

Everything here starts at the **Engagement** selector in the sidebar.

- **Switch:** pick another engagement. The address bar follows, so a copied link opens the same engagement and view.
- **Create:** select **New**. The guided setup walks you through scope, machine and first session. **Quick create** only asks for a name and the scope. You can also use [`riftor engagements create`](/reference/cli/#riftor-engagements).
- **Edit:** open the menu next to the selector and choose **Edit Engagement** to change the name, target, scope, noise profile or status. Running sessions use the new scope from their next tool call.
- **Back up or move:** [export an archive](/guides/archives/).

### Status

| Status | Effect |
| --- | --- |
| `active` | The default. |
| `paused`, `archived` | The Dashboard shows the status, and a running scan doesn't start its next stage. |

Pausing does **not** stop agents that are already working. [Stop](#finish-a-session) those yourself.

### Delete

**Delete Engagement** is in the same menu. It stops the engagement's sessions and removes its assets, findings, evidence, transcripts and approvals from the database. You can't undo it, so export an archive first if you might need anything again. Deleting needs a token that isn't limited to one engagement.

Files that agents saved, such as reports, stay on disk. The dialog shows the folder, so you can delete it yourself. A new engagement with the same name gets a folder of its own.

## Start a session

In **Ops Console**, the two buttons above the session list start work. Both need a machine with `omp` or `pi` [installed and signed in](/guides/runtimes/).

### One agent

**New Agent Session** starts a single agent. Choose the machine, provider, [role](/guides/runtimes/#session-roles), model and thinking level, and give it a first instruction. With **Reports To**, the session reports its results to an orchestrator instead of working on its own.

### A scan

**Launch Pipeline** runs one or more agents after each other. **Depth** decides how many:

| Depth | Agents | Use it to |
| --- | --- | --- |
| `quick` | Recon | Map subdomains, services and endpoints. |
| `baseline` | Recon, then tester | Also check for known vulnerabilities, hidden directories and missing security headers. |
| `full` | Recon, then tester, then analyst | Also test for access control, injection and similar flaws, then deduplicate the findings and write a Markdown report. |

Each agent starts when the one before it finishes its turn without an error. If one fails, the scan stops there. The goal of the scan is then marked as blocked, with the reason, under **Attack Surface → Exploration Lineage** and on the Dashboard. It is marked as completed once the last agent has finished.

Short problems don't stop a scan. If the provider is overloaded for a moment, or the conversation gets too long for the model, the agent tries again or summarizes the conversation, and goes on. The session shows what it's doing.

A scan on a [remote node](/guides/remote-nodes/#network-drops) goes on if you restart Riftor in the meantime. Anywhere else, the agent ends together with Riftor, and the scan stops there.

### An autonomous goal

Choose **Autonomous Planner Goal** in the same dialog to describe what you want to find out. A planner breaks the goal into steps and delegates them to other agents.

## Work with a running session

| Action | What happens |
| --- | --- |
| **Send** | Gives an idle agent its next instruction. |
| **Steer** | Reaches a working agent in the middle of its turn, without stopping it. |
| **Abort** | Ends the current turn. The session stays open for your next instruction. |
| Model, thinking level | Change without restarting the session. |

You can do the same from a terminal with [`riftor attach`](/reference/cli/#riftor-attach). When an agent needs a decision, the session is blocked until you answer its [approval](/guides/scope-and-approvals/).

## Finish a session

All of these end the agent and the commands it's running, including those in the background. The transcript, findings and evidence stay.

| Action | Use it when | Afterwards |
| --- | --- | --- |
| **Stop** | You want to interrupt the work. | Listed as `stopped`. |
| **Settle** | The work is done. | Listed as `settled`. Orchestrators do this for agents they started. |
| **Archive** | You don't need to see it anymore. | Moves to **Archived** at the bottom of the session list. |

**Resume** starts the agent again with its earlier context. It works for stopped, settled and archived sessions, and after an error. Sessions on your local machine also stop when the control plane restarts, and can be resumed the same way. A session can't be resumed once its machine was removed. To delete a session with its transcript, use the API: `DELETE /api/sessions/<id>`.

Riftor can't end commands that run as another user, for example with `sudo`. It also leaves those alone that were detached on purpose, for example in `tmux`, because you may be using the same `tmux` yourself. The same goes for commands that were running when Riftor itself was killed, for example with `kill -9` or because the machine ran out of memory. End these on the machine if you need to.

## Put a session under an orchestrator

An orchestrator is told when an agent that reports to it finishes a turn, and can then read its output and guide it. Agents started by an orchestrator report to it automatically.

To assign a session that works on its own, find it under **Standalone Sessions** on the Dashboard and choose an orchestrator in **Attach to orchestrator…**.
