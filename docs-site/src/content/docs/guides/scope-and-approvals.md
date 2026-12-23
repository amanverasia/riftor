---
title: Scope and approvals
description: How engagement scope is matched, which actions pause for approval, and how to resolve them.
---

Every engagement has a scope. Before an agent runs a network command or sends a request, the Riftor extension checks the target host against that scope. Depending on the tool, a target outside scope either pauses for a human or is refused outright, and dangerous commands pause for a human.

## Defining scope

A scope has a `target`, an `inScope` list, an `outOfScope` list and a `mode`. Set it when you create the engagement in Mission Control or with the CLI:

```sh
riftor engagements create "Acme" --target acme.example --in-scope acme.example,203.0.113.0/24 --out-of-scope admin.acme.example --mode strict
```

Entries can be domains, IP addresses or CIDR ranges. A domain entry matches the domain and its subdomains. You can edit scope later in Mission Control (**Attack Surface**), and paste a program's scope text into the scope parser to split it into in-scope and out-of-scope lines.

## How matching works

The matcher (`scopeMatcher.ts` in `@riftor/contracts`) is anchored on label boundaries, so `evil-acme.example` does not match `acme.example`.

- It strips the scheme, user info, path, query, fragment, port and trailing dot from a host, and a leading `*.` from wildcard entries.
- It validates IPv4 octets (0 to 255) and CIDR prefix lengths (0 to 32).
- IPv4-mapped IPv6 addresses (`::ffff:10.0.0.5`, `::ffff:a00:5`) are compared as their IPv4 address, so they match IPv4 and CIDR rules in both lists.
- An entry containing `/` that looks like a CIDR range but is not valid (for example `10.0.0.0/33` or `10.0.0.0/`) never matches, and the API rejects it with HTTP 400 when you create an engagement or update its scope. Trailing commas, semicolons and whitespace (`10.10.99.0/24,`) are trimmed.
- `riftor_http` and `riftor_probe` only accept `http:` and `https:` URLs; `file://`, `gopher://` and other schemes are refused before any scope check or request.
- It checks `outOfScope` before `inScope`, so an exclusion always wins.
- Ambiguous numeric IP spellings (octal, hex, 32-bit integer) are treated as out of scope rather than guessed at.
- Well-known OSINT infrastructure such as `crt.sh`, `api.shodan.io` and `web.archive.org` is exempt.
- Riftor's own metadata tools (`riftor_scope`, `riftor_asset`, `riftor_exploration` and similar), local file utilities and shell variables are not treated as network targets. Heredoc bodies written to a file by a non-executing command (for example `cat > notes.txt <<EOF`) are skipped, but a heredoc fed to an interpreter or shell (`bash <<EOF`, `python3 - <<EOF`) is code, so hosts inside it are checked like any other command.

Each host gets one of three verdicts: `in_scope`, `out_of_scope` or `unlisted` (matches nothing).

### Private, loopback and metadata hosts

Loopback, private, link-local, carrier-grade NAT (`100.64.0.0/10`, including Tailscale addresses) and cloud-metadata addresses (`169.254.169.254`, `100.100.100.200`, `metadata.google.internal`, `fd00:ec2::254`) are never exempted just because they are local. A literal private host is allowed only when it is explicitly listed in `inScope` (exact host/IP or a covering CIDR) — listing a local lab range such as `127.0.0.0/8` or `192.168.1.0/24` there makes it a first-class target. Domain names are also resolved and **every** A/AAAA record is checked: an in-scope hostname that resolves to a private address (DNS rebinding) is treated the same way, and is allowed only when the resolved address itself is explicitly listed in-scope by IP/CIDR. If resolution fails, the literal checks still apply (the Riftor Browser goes further and blocks the request). There is no loopback exemption in the `bash` gate either, so reaching Caido, Burp or the control plane itself by address counts as reaching a private host.

## Strict and flexible mode

| Verdict | `strict` | `flexible` |
| --- | --- | --- |
| `in_scope` | allowed | allowed |
| `unlisted` | stopped | allowed |
| `out_of_scope` | stopped | stopped |

`strict` is the default. "Stopped" means one of two things, depending on the tool.

## Where checks run

**Scan and orchestrator startup.** The control plane checks targets before it creates a goal or launches a session. Scans use the supplied target or the engagement’s primary target. Orchestrators use the primary target and also check any target supplied in the request. A target containing control characters or line breaks returns HTTP `400`. An excluded target or a strict-mode unlisted target returns HTTP `403`. Operator-supplied goal text is capped at 2,000 characters and quoted as a single line in the prompt.

**Operator prompt.** Before the agent runs a `bash` command or a Caido sender tool (`caido_send_request`, `caido_batch_send`, `caido_edit_request`, `caido_race_window_send`), the extension checks the target host. If the verdict is "stopped" — out-of-scope, unlisted in strict mode, or a private/loopback/metadata host (literal or DNS-resolved) that is not explicitly in-scope — the session pauses and asks you, as described [below](#the-approval-flow). Only the OSINT infrastructure hosts are skipped; loopback addresses are no longer exempt. If no operator interface is available to ask, the call is blocked. The same private-host prompt applies inside `riftor_http`, `riftor_recon` and `riftor_probe` when an operator interface is available; without one, those tools refuse the request. In standalone mode (no engagement scope), private targets prompt when a UI is present and otherwise run with a warning posture so local workflows keep working.

**Hard block.** The tools `riftor_http`, `riftor_recon`, `riftor_probe`, `riftor_burp` and `riftor_browser` check the host again inside the tool and refuse with a `BLOCKED` error. There is no override prompt for the scope verdict itself when scope is known (unknown scope is handled separately, [below](#when-scope-cannot-be-loaded)); the private-host prompt described above is the only exception. To let the agent continue, add the host to the engagement's in-scope list (for example from an earlier **Allow Host for Engagement**, or in **Attack Surface**). `riftor_burp` scans the whole argument tree for URLs, `Host:` headers and IPv4 literals and checks every non-OSINT host, including private literals; the control plane also resolves each Burp destination and blocks it when any A/AAAA record is a private, loopback or metadata address not explicitly listed in-scope by IP/CIDR, so an in-scope hostname with a static record to a private address cannot reach it through Burp, and a Burp destination that cannot be resolved at all is blocked rather than forwarded (fail closed). Burp still resolves the name again when it connects, so a check-to-connect DNS-rebinding race through Burp's own resolver remains a residual risk.

The [Riftor Browser](/guides/browser/) is additionally guarded on the control plane: it blocks out-of-scope requests, blocks private, loopback and metadata addresses unless they are explicitly in scope, and in strict mode blocks top-level navigation to unlisted hosts. The guard resolves hostnames and checks every A/AAAA record for **all** requests — navigations and subresources alike — not only top-level Documents. Each browser context also connects through its own local proxy that dials only the addresses it checked, so DNS rebinding cannot swap in a private address after the check, and a failed lookup blocks the request instead of allowing it. See [Network pinning](/guides/browser/#network-pinning).

## When scope cannot be loaded

If the extension is connected to the control plane but the engagement snapshot cannot be fetched (an error, or a response without a readable scope), checks do not silently skip. The extension retries the fetch on subsequent tool calls and warns the operator once with a `scope_unavailable` warning. While scope is unknown, network-bearing calls — `bash` commands with hosts, Caido sender tools, and `riftor_http`, `riftor_recon`, `riftor_probe`, `riftor_burp` and `riftor_browser` — pause for operator confirmation like an out-of-scope prompt; if no operator interface is available, they are blocked with a `scope_unavailable` reason. If a usable scope was already fetched earlier in the session, a transient failure keeps using that cached scope instead. Running standalone with no control plane configured is unchanged: no scope is set and no such prompts appear.

## Dangerous commands

Separately from scope, the extension asks for approval before running a `bash` command that matches one of these rules:

- destructive `rm -rf` at the filesystem root, `*` or the home directory
- filesystem format or wipe (`mkfs`, or `dd` writing to a device)
- a fork bomb
- a network flood or DoS utility (`--flood`, `hping3`, `slowloris`)
- `masscan` at a rate above 5000 packets per second

## The approval flow

When a prompt-path check fails, the session moves to `blocked`, an approval is stored and broadcast, and it shows up in the Attention Queue and the approval drawer. Approvals have a kind: `out_of_scope`, `dangerous_command`, `budget_limit`, `browser_install`, or an agent-initiated `agent_confirm`, `agent_select` or `agent_input`.

For scope approvals you choose:

- **Allow Once** for this command only.
- **Allow Host for Engagement**, which adds the host to `inScope`.
- **Deny**.

Riftor records which operator resolved each approval. From a terminal:

```sh
riftor approvals                   # list pending approvals
riftor approvals approve <id>
riftor approvals deny <id>
```

If the text contains a code such as `\u001b` or `\u202e`, look twice. Riftor writes control characters and changes of the reading direction like this, because they could otherwise hide or reorder a part of the command.

Viewers cannot resolve approvals. See [Access and RBAC](/reference/access-rbac/). To get pinged when an approval is waiting, set up a [webhook](/guides/webhooks/).

An open approval expires when its session is stopped, settled, archived or deleted, when its agent ends, or when you abort the turn.

Decisions are delivered to the agent runtime before being committed. If a remote node is temporarily offline, resolution returns HTTP `503` and keeps the approval pending so you can retry once the node reconnects. If the agent process has exited or its stdin is closed, resolution returns HTTP `409`, expires the approval, unblocks the session into `error`, and surfaces the failure in the approval drawer.

## Noise profiles

An engagement also has a noise profile, `quiet`, `balanced` or `aggressive`, which tunes the rate and timing flags agents use for tools such as nmap, ffuf, nuclei and feroxbuster.
