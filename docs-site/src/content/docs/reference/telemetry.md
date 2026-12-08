---
title: Telemetry and opt-out
description: What anonymous usage data Riftor sends, what it never sends, and how to turn it off.
---

Release builds of the control plane send anonymous usage counts. Telemetry is on by default and easy to turn off. Remote nodes (`riftor node join`) and the agent extension never send anything. Builds run from source do not send either.

## What is sent

**Heartbeat, every 15 minutes:** the Riftor version, OS and CPU type, install method (`homebrew`, `binary` or `source`), and how many sessions are running and remote nodes are online, as ranges.

**Daily summary, once per finished UTC day:**

- per runtime and model: sessions started and settled, their summed cost, agent findings logged, and review decisions (approved, rejected, needs more evidence)
- report generations by format, and whether they were redacted

Model names outside a fixed list of public models are sent as `other`. The synthetic sample engagement and manually added findings are left out.

Both messages carry a random install id that is replaced every 30 days.

## What is never sent

Targets, hostnames, IPs, scope, finding text, evidence, severities, reports, prompts, agent output, credentials, file paths, engagement names or ids, and operator identities.

## See exactly what would be sent

In **Settings → Usage data**, choose **Show exactly what's sent** to view the next payload. The same data is available from `GET /api/settings/telemetry/preview`.

## Private usage dashboard

Collector maintainers can open `/v1/stats/dashboard` on the telemetry Worker
and sign in as `riftor` with the collector stats token as the password. The
dashboard shows an hourly snapshot of install activity, version adoption,
runtime usage, and reported model costs. Aggregate usage data is private
during this rollout stage.

## Turn it off

Any one of these works:

- In the web UI: **Settings → Usage data** (admins only).
- Set `DO_NOT_TRACK=1` in the environment of `riftor start`.
- Set `RIFTOR_TELEMETRY=0`. `false`, `off` and `no` also work.

The environment variables override the setting. `riftor start` prints a line saying whether usage data is on or off.

The setting lives in `~/.riftor/telemetry.json`. If that file cannot be read or is malformed, Riftor treats telemetry as disabled and sends nothing, so a corrupt file can never undo an opt-out.

Until an admin acknowledges it, Mission Control shows an informational banner about usage data. Changing the setting needs an `admin` token that is not pinned to an engagement.
