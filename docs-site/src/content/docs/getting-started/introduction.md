---
title: Introduction
description: What Riftor is, what it runs, and how the pieces fit together.
---

Riftor is a multi-machine red-team agent harness with a Mission Control web UI. It drives the agent CLIs you already have (`omp`, `pi`, and ACP-compatible agents) on your local machine and on remote machines, and gives every session the same engagement scope, asset graph, methodology checklist and evidence vault.

It is a TypeScript and Bun project. It stores everything in a local SQLite database (WAL mode), so there is no Docker or Postgres to run.

## What you get

- **A control plane.** One daemon (`riftor start`) serves the Mission Control web UI, a REST API, a WebSocket stream and an [MCP endpoint](/reference/mcp/).
- **Agents on any machine.** Run sessions locally, or on a remote box that [joins outbound](/guides/remote-nodes/) over Tailscale or any network. An SSH fallback exists for hosts where you cannot install Riftor.
- **A shared engagement.** Scope rules, an asset graph, an exploration graph, a 140-item OWASP and business-logic methodology checklist, findings and evidence all live in one place and are visible to every session.
- **Guardrails.** A scope matcher and a dangerous-command gate run before an agent touches the network. Out-of-scope or risky shell commands pause for an [operator approval](/guides/scope-and-approvals/), and the network tools refuse out-of-scope targets outright.
- **Evidence and reports.** HTTP exchanges, Caido requests, screenshots and PoC artifacts are linked into a [SHA-256 chain](/concepts/evidence-chain/). Findings go through [human review](/guides/findings-review/) and export as [redacted reports](/guides/reports/).

## How the pieces fit

| Piece | What it does |
| --- | --- |
| Control plane | The `riftor start` daemon. Holds state, serves the UI, spawns and supervises sessions. |
| Mission Control | The web UI. See the [tour](/guides/mission-control/). |
| Agent runtime | `omp`, `pi` or an ACP agent, started with the Riftor extension injected. See [Runtimes](/guides/runtimes/). |
| Extension | A single-file bundle that gives the agent `riftor_*` tools and enforces scope. |
| Node daemon | `riftor node join` on a remote machine. Holds an outbound WebSocket to the control plane. |
| CLI | The `riftor` command. See the [CLI reference](/reference/cli/). |

For the deeper design, read [Architecture](/concepts/architecture/).

## Next steps

1. [Install Riftor](/getting-started/install/).
2. Follow the [Quickstart](/getting-started/quickstart/).
3. Add a [remote node](/guides/remote-nodes/) if you want agents on other machines.
