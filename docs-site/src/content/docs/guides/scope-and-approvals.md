---
title: Scope and approvals
description: How engagement scope is matched, which actions pause for approval, and how to resolve them.
---

Every engagement has a scope. Before an agent runs a network command or sends a request, the Riftor extension checks the target host against that scope. Anything outside it, and anything dangerous, pauses for a human.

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
- It checks `outOfScope` before `inScope`, so an exclusion always wins.
- Ambiguous numeric IP spellings (octal, hex, 32-bit integer) are treated as out of scope rather than guessed at.
- Well-known OSINT infrastructure such as `crt.sh`, `api.shodan.io` and `web.archive.org` is exempt.
- Riftor's own metadata tools (`riftor_scope`, `riftor_asset`, `riftor_exploration` and similar), local file utilities and shell variables are not treated as network targets, and heredocs are skipped.

Each host gets one of three verdicts: `in_scope`, `out_of_scope` or `unlisted` (matches nothing).

## Strict and flexible mode

| Verdict | `strict` | `flexible` |
| --- | --- | --- |
| `in_scope` | allowed | allowed |
| `unlisted` | asks the operator | allowed |
| `out_of_scope` | asks the operator | asks the operator |

`strict` is the default.

Scope checks cover shell commands, `riftor_http` and `riftor_recon`, Caido senders, [Burp calls](/guides/burp-caido/) and every navigation and subresource request of the [Riftor Browser](/guides/browser/). Burp and Browser checks do not exempt loopback addresses.

## Dangerous commands

Some commands need approval regardless of scope. The extension flags destructive deletes at the filesystem root or home, `mkfs` and `dd` to a device, fork bombs, flood or DoS utilities (`--flood`, `hping3`, `slowloris`) and high-rate `masscan`.

## The approval flow

When a check fails, the extension asks the control plane for a decision. The session moves to `blocked`, an approval is stored and broadcast, and it shows up in the Attention Queue and the approval drawer. Approvals have a kind: `out_of_scope`, `dangerous_command`, `budget_limit`, `browser_install`, or an agent-initiated `agent_confirm`, `agent_select` or `agent_input`.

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

Viewers cannot resolve approvals. See [Access and RBAC](/reference/access-rbac/). To get pinged when an approval is waiting, set up a [webhook](/guides/webhooks/).

## Noise profiles

An engagement also has a noise profile, `quiet`, `balanced` or `aggressive`, which tunes the rate and timing flags agents use for tools such as nmap, ffuf, nuclei and feroxbuster.
