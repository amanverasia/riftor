---
title: Runtimes
description: The omp, pi and ACP agent runtimes that Riftor drives, and how the extension is injected.
---

Riftor does not ship its own model client. It drives agent CLIs you already have installed and signed in, and gives each of them the same engagement through an injected extension.

## Supported runtimes

| Provider | What runs | Transport |
| --- | --- | --- |
| `omp` | the `omp` CLI | `--mode rpc` over stdio |
| `pi` | the `pi` CLI | `--mode rpc` over stdio |
| `acp` | an ACP-compatible agent, started as `omp --mode acp` (or `pi` if `omp` is absent) | JSON-RPC 2.0 over stdio |

Riftor looks for `omp` and `pi` on each machine's `PATH`. The probe records which are installed. A session needs a provider that is installed and signed in; use the [readiness check](/guides/remote-nodes/#readiness-checks) to see which are.

## How a session is launched

Locally, Riftor starts the agent with:

```text
<binary> --mode rpc --session-dir <dir> --no-extensions -e <riftor-extension.mjs>
```

- `--no-extensions` stops any extensions you installed globally from interfering. Only the Riftor extension loads.
- `--session-dir` keeps the session on disk. Riftor adds `--continue` when you resume a session, so a stopped session can pick up where it left off.
- Model and thinking level are passed with `--model` and `--thinking` when set, and a live session can switch them without restarting.

On a remote node the daemon does the same on that machine. Over SSH, Riftor stages the extension and launches through an SSH command.

If the agent reports a provider error, Riftor stores it as an `error` message in the transcript and the session moves to `error` status.

## The extension

The extension is a single-file, zero-dependency bundle (`riftor-extension.mjs`). It registers the `riftor_*` tools the agent uses, adds role prompts, guards every `tool_call` against [scope and danger rules](/guides/scope-and-approvals/), and auto-ticks the methodology checklist from tool results.

Tools include `riftor_scope`, `riftor_asset`, `riftor_recon`, `riftor_http`, `riftor_probe`, `riftor_finding`, `riftor_evidence`, `riftor_methodology`, `riftor_payloads`, `riftor_notes`, `riftor_report`, `riftor_exploration`, `riftor_delegate`, `riftor_machines`, `riftor_sessions`, `riftor_burp` and `riftor_browser`.

Output from `riftor_http`, `riftor_recon` and `riftor_burp`, and evidence read back with `riftor_evidence`, is wrapped in untrusted nonce delimiters so the model treats target content as data, not instructions.

## Session roles

Each session has a role: `recon`, `tester`, `analyst`, `operator`, or an orchestrator role (`orchestrator`, `red_teamer`, `report_maker`, `planner`). Orchestrator roles can delegate work to other sessions on any online machine with `riftor_delegate`.

## Session status

A session is `starting`, `idle`, `working`, `blocked` (waiting for an approval), `stopped`, `settled`, `archived` or `error`.

## Session tokens

Every spawned session gets its own ephemeral `RIFTOR_SESSION_TOKEN`, bound to that session, its engagement and its machine. See [Access and RBAC](/reference/access-rbac/#session-tokens).
