---
title: Telemetry and opt-out
description: What anonymous usage data Riftor sends, what it never sends, and how to turn it off.
---

Release builds of the control plane send anonymous usage counts. Telemetry is on by default and easy to turn off. Remote nodes (`riftor node join`) and the agent extension never send anything. Builds run from source do not send either.

## What is sent

**Heartbeat, every 15 minutes:** the Riftor version, OS and CPU type, install method (`homebrew`, `binary` or `source`), and how many sessions are running and remote nodes are online, as ranges.

**Daily summary, once per finished UTC day:**

- per runtime and model: sessions started and settled, summed cost, token totals (input, output, cache reads and writes), agent findings logged, and review decisions (approved, rejected, needs more evidence)
- report generations by format, and whether they were redacted
- injection-probe counts by class

Model names outside a fixed list of public models are sent as `other`. The synthetic sample engagement and manually added findings are left out.

Both messages carry a random install id that is replaced every 30 days.

## What is never sent

Targets, hostnames, IPs, scope, finding text, evidence, severities, reports, prompts, agent output, credentials, file paths, engagement names or ids, and operator identities.

## See exactly what would be sent

Run `riftor telemetry status` to see the saved preference, whether sending is active and why. `riftor telemetry preview` shows the next heartbeat and daily summary locally, without sending anything or starting the control plane. Both commands accept `--json`. See the [CLI reference](/reference/cli/#riftor-telemetry) for directory and connection options.

In **Settings → Usage data**, choose **Show exactly what's sent** to view the next payload.
Opening the preview requests fresh data. If it fails, choose **Retry** to load a new
preview without changing your preference. The [privacy settings API](/reference/privacy-api/)
describes the equivalent preview and how to distinguish a saved preference from actual sending.

## Private usage dashboard

Collector maintainers can open `/v1/stats/dashboard` on the telemetry Worker
and sign in through Cloudflare Access. The dashboard shows an hourly snapshot
of install activity, version adoption, runtime usage, and reported model costs.
Aggregate usage data is private and not published publicly.

## Turn it off

Any one of these works:

- Run `riftor telemetry off` for the local installation. To opt back in, run `riftor telemetry on`.
- In the web UI: **Settings → Usage data** (admins only).
- Set `DO_NOT_TRACK=1` in the environment of `riftor start`.
- Set `RIFTOR_TELEMETRY=0`. `false`, `off` and `no` also work.

The environment variables override the setting. `riftor start` prints a line saying whether usage data is on or off.

The setting lives in `~/.riftor/telemetry.json`. If that file cannot be read or is malformed, Riftor treats telemetry as disabled and sends nothing, so a corrupt file can never undo an opt-out.

If you see the usage data notice, **Review in Settings** opens the preference.
Saving an opt-out also dismisses the notice. Dismissing the notice by itself
leaves the preference unchanged. If dismissal fails, the notice stays visible
so you can try again. Changing the setting needs an `admin` token that is not
pinned to an engagement.
