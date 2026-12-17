---
title: Quickstart
description: Start the control plane, open Mission Control and run your first engagement.
---

This walks through a local setup on one machine. It assumes you have [installed Riftor](/getting-started/install/) and that `omp` or `pi` is installed and signed in.

## 1. Start the control plane

```sh
riftor start
```

From a source checkout, use `bun run riftor start` after `bun run build`.

`riftor start` listens on `http://127.0.0.1:4777`, creates `~/.riftor/config.json` with a private operator token on first run (mode `0600`), probes your local tools and providers, and prints your Mission Control URL. In an interactive terminal the URL includes the token:

```text
Local URL: http://127.0.0.1:4777/#token=<operator-token>
```

When output is piped, captured in logs, or run detached, only the bare URL prints, plus a hint that the master token is in `~/.riftor/config.json`:

```text
Local URL: http://127.0.0.1:4777
  Token: stored in ~/.riftor/config.json — open Mission Control and paste it when prompted, or run `riftor status` after signing in.
```

Open the URL and paste the token on the sign-in screen if it was not in the link. On macOS and Linux `riftor start` also opens the URL in your browser; pass `--no-open` to skip this. The web UI saves the token and strips it from the address bar straight away.

:::tip
Run `riftor doctor` first if anything looks wrong. It reports problems with the config file, the Web UI bundle, the port and Tailscale.
:::

## 2. Try the sample engagement

To look around without touching a real target, create the synthetic sample:

```sh
riftor engagements seed-sample
```

All targets, captures and credentials in it are invented `.test` fixtures. No testing is performed.

## 3. Create an engagement

Use the **Guided First-Engagement Setup Wizard** in Mission Control, or the CLI:

```sh
riftor engagements create "Acme web app" \
  --target app.example.com \
  --in-scope app.example.com,api.example.com \
  --out-of-scope admin.example.com \
  --mode strict
```

If you leave out `--in-scope`, the target itself is the only in-scope entry. `--mode` is `strict` or `flexible`; see [Scope and approvals](/guides/scope-and-approvals/).

## 4. Launch a session

In **Ops Console**, launch a scan or start a single agent. A `quick` scan only does reconnaissance, `baseline` also tests what it finds, and `full` ends with a written report. See [Engagements and sessions](/guides/engagements-and-sessions/#a-scan). Always check the [review state](/guides/findings-review/) of findings before you share any results.

Check on things from a terminal:

```sh
riftor status
riftor sessions list
riftor attach <sessionId>
riftor tui
```

`riftor attach` replays the transcript, streams new output, and lets you type prompts. Type `/abort` to abort the turn and `/quit` to leave. `riftor tui` opens a live [terminal dashboard](/guides/terminal/) with all agents, their transcripts and the approvals.

## 5. Handle approvals

When an agent wants to run a shell command against an unlisted or out-of-scope host, or run a risky command, the session blocks and an approval appears in Mission Control and in `riftor tui`. You can also resolve it from the CLI:

```sh
riftor approvals
riftor approvals approve <approvalId>
riftor approvals deny <approvalId>
```

## 6. Review findings and export

Agent findings arrive as `needs_review`. Approve, reject or ask for more evidence in the [Findings review](/guides/findings-review/) panel, then export a [redacted report](/guides/reports/).

## Reach it from other devices

To use Mission Control from a phone or another computer on your Tailnet:

```sh
riftor start --tailscale
```

Then see [Remote nodes](/guides/remote-nodes/) and [Access and RBAC](/reference/access-rbac/).
