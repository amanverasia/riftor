---
title: Riftor Browser
description: A scope-checked headless Chromium for agents, with live mirroring and saved login profiles.
---

The Riftor Browser gives agents a real browser for single-page apps and authenticated flows. The agent uses it through the `riftor_browser` tool, and you watch and take over from the **Browser** view in Mission Control.

When the viewport has keyboard focus, `Tab` and `Shift+Tab` move to the next
or previous control in Mission Control. `Escape` returns focus to the mirror
controls. These keys stay local. Other input reaches the page in the order you
made it.

The mirror refreshes about once a second and pauses while its tab is in the
background.

## What it does

- Runs headless Chromium on the machine where the session runs, in browser contexts that belong to an engagement.
- Checks **every** navigation and subresource request against engagement scope on the control plane. Out-of-scope requests and private, loopback or metadata addresses that are not explicitly in scope are blocked. Hostnames are resolved and every A/AAAA record is checked for all request types, so an in-scope name that resolves to `127.0.0.1` or a metadata address (DNS rebinding) is blocked too, unless that address range is itself listed in-scope. The agent-side `riftor_browser` tool applies the same shared check before navigating. Connections are pinned to the checked addresses, as described in [Network pinning](#network-pinning).
- Mirrors the page live in Mission Control so you can watch, and lets you click and type to log in yourself.
- Saves and reuses **auth profiles** (cookies and storage) per engagement, so an agent can start already signed in.
- Captures screenshots as evidence in the [SHA-256 chain](/concepts/evidence-chain/), optionally linked to a finding.

## Network pinning

Chromium never resolves target hostnames itself. Each browser context sends all of its traffic through its own small proxy on `127.0.0.1`, which runs alongside the browser on the same machine (the control plane or a remote node). For every connection, the proxy:

1. Resolves the hostname once and checks **every** returned address against the engagement's scope and the private, loopback, link-local and metadata rules.
2. Connects to one of those checked IP addresses, never to the hostname. A DNS-rebinding server that gives the check a public address and then gives the browser `127.0.0.1` or `169.254.169.254` cannot redirect the connection, because there is no second lookup.
3. Tunnels HTTPS and `wss://` with `CONNECT`, so TLS stays end-to-end between Chromium and the site and certificates are still validated against the hostname. Riftor does not intercept TLS.

DNS failures and timeouts **fail closed**: the request is refused with `502`. A blocked destination gets `403`. Loopback addresses are not exempt from the proxy, so a local lab target is reachable only when its address is listed in scope, for example `127.0.0.1` or `192.168.1.0/24`. Each proxy connection carries one destination. Plain HTTP requests are sent with `Connection: close`, so the browser opens a new connection, which is checked again, for its next request. Chromium is launched with QUIC disabled and with a policy that keeps WebRTC from using UDP outside the proxy.

The pre-flight check on each request still runs as well. It applies strict-mode navigation rules and records blocked requests for the **Browser** view. If its quicker DNS lookup fails, it lets the request through, and the proxy then makes the final decision.

## Runtime provisioning

Chromium is provisioned lazily. Riftor looks for a Chromium-based browser already on the machine (Chrome, Chromium, Brave, Edge or a headless shell), and otherwise downloads a managed Chromium the first time it is needed. That install pauses behind a `browser_install` [approval](/guides/scope-and-approvals/), so nothing downloads until an operator says yes.

To set Chromium up ahead of time, pick the **Full** profile in the [shell installer](/getting-started/install/#shell-installer), or run [`riftor browser install`](/reference/cli/#riftor-browser) on the machine. It writes to `~/.riftor/browser-runtime` (or `$RIFTOR_DATA_DIR/browser-runtime`). Both the control plane and `riftor node join` daemons on that machine pick it up. `riftor browser status` shows which runtime will be used.

Chrome for Testing does not publish checksums, so managed installs use a Chrome for Testing version pinned in each Riftor release. The `chrome-headless-shell` ZIP is downloaded only from its official Google Storage HTTPS URL, with redirects refused, and its SHA-256 is checked against the digest shipped with Riftor before extraction. A mismatch deletes the download and stops the install. Supported platforms are macOS (arm64, x64) and Linux x64. Elsewhere, set `RIFTOR_BROWSER_PATH` to a local browser.

To install the latest Stable instead of the pinned version, set `RIFTOR_ALLOW_UNVERIFIED_CHROMIUM=1` in the environment of the process doing the install. This applies to the CLI, the Full shell installer, and installs requested through Mission Control. The download then skips SHA-256 verification unless that version happens to be pinned, and Riftor logs a warning. The HTTPS URL restriction still applies.

The browser process starts with a scrubbed environment. Control-plane tokens, Caido and Burp secrets, OSINT keys and provider API keys are never passed to Chromium. Idle browser contexts close after 10 minutes.

## The agent tool

`riftor_browser` takes an `action`:

| Action | Purpose |
| --- | --- |
| `status` | Is a runtime available and a context open? |
| `navigate` | Go to an HTTP or HTTPS `url`. |
| `snapshot` | Read the current page. |
| `click` | Click a `selector` or `x`/`y` coordinates. |
| `type` | Enter `text` into a `selector`, with optional `clear` and `submit`. |
| `screenshot` | Save a screenshot as evidence, with `title`, optional `findingId` and `format` (`jpeg` default, or `png`). |
| `profiles` | List saved auth profiles. |
| `use_profile` | Load a saved profile by `profileName`. |
| `save_profile` | Save the current session as a profile. |
| `close` | Close the context. |

Page content that comes back to the agent is wrapped in untrusted nonce delimiters.

## Auth profiles

Profile names are lowercase letters, digits, `.`, `_` and `-`, up to 64 characters, starting with a letter or digit. They are stored per engagement under `<dataDir>/browser-profiles`. Treat them as secrets, since they hold live session cookies.

A typical flow: open the Browser view, log in by hand, save the profile, then tell the agent to `use_profile` that name.

Profiles are only ever sent to the machine and engagement the control plane
requested them for. A remote node cannot reassign its browser context to
another engagement or session: the control plane pins that identity itself and
refuses context ids that are malformed or already owned by another engagement.
