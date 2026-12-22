---
title: Agent tools
description: The riftor_* tools that agents use inside a session, with their actions and parameters.
---

The [extension](/guides/runtimes/#the-extension) gives these tools to every agent that Riftor starts. Use this page to see what your agents can do, or to write precise instructions for them, such as "check `/orders` with `riftor_probe` for SQL injection".

Tools that contact a target check the [engagement's scope](/guides/scope-and-approvals/) first. Tools marked **untrusted** return content from the target. It is wrapped in markers with a random value, so the agent can treat it as data and not as instructions.

To connect a program of your own, use the [MCP server](/reference/mcp/) instead. It offers a different, smaller set of tools.

## Scope and attack surface

| Tool | Actions | Notes |
| --- | --- | --- |
| `riftor_scope` | `view`, `check` a `host` | Read-only. Only people can change the scope. |
| `riftor_asset` | `list`, `add`, `bulk_add`, `update_coverage` | The shared asset graph. `list` returns 50 assets by default and 200 at most; continue with `offset`. |
| `riftor_exploration` | `overview`, `add_intent`, `add_fact`, `add_hint`, `prove_goal` | Goals, plans and facts, linked to assets. |
| `riftor_methodology` | `view`, `check`, `uncheck`, `add_notes` | The shared checklist. `riftor_recon`, `riftor_probe` and `riftor_http` check their items themselves if they worked. |

## Testing

| Tool | Parameters | Notes |
| --- | --- | --- |
| `riftor_recon` | `task`, `target`, `batchTasks`, `timeout` | **Untrusted.** See the [tasks](#recon-tasks). Doesn't follow redirects. |
| `riftor_http` | `url`, `method`, `headers`, `body`, `cookie`, `followRedirects`, `insecure` | **Untrusted.** Checks the scope again for every redirect, and drops credentials when one leads to another origin. Values are sent literally: an `@`-leading body is not read from a file, a header starting with `@` is refused, and `cookie` must be `name=value`. |
| `riftor_probe` | `url`, `vulnClass`, `param`, `location`, `method`, `value`, `payloads`, `maxPayloads`, `intrusive` | **Untrusted.** Tests one parameter. See [probe classes](#probe-classes). |
| `riftor_browser` | `action` and its parameters | **Untrusted.** See [Riftor Browser](/guides/browser/#the-agent-tool). |
| `riftor_burp` | `status`, `tools`, `call` | **Untrusted.** See [Burp](/guides/burp-caido/#agent-tool). |
| `riftor_payloads` | `category`, `context` | Returns example payloads for common vulnerability classes, from `xss` to `file_upload`. Sends nothing. |

`riftor_http` and `riftor_probe` store the exchange as evidence when `saveEvidenceTitle` is set, and link it to `findingId`.

### Recon tasks

`subdomains`, `ports`, `ports_full`, `tech`, `dirs`, `headers`, `whois`, `dns`, `nuclei`, `ssl`, `wayback`, `js_files`, `params`, `shodan` and `github_dorks`. `batch` runs several of them; choose which with `batchTasks`.

Most tasks run a program such as `nmap` or `nuclei`, which must be installed on the machine. `shodan` and `github_dorks` need an [API key](/reference/configuration/#environment-variables).

A task is cut off after 3 minutes, or after 15 with the `quiet` [noise profile](/guides/scope-and-approvals/#noise-profiles). The agent is told which results are incomplete, and can give a task up to an hour with `timeout`, in seconds.

### Probe classes

`sqli`, `nosql`, `lfi`, `ssrf`, `cmd`, `ssti` and `crlf`. Each class has its own proof, for example a database error or the known contents of a file, and is compared with a harmless request. A difference in response length alone never counts.

A probe sends 12 payloads by default and 40 at most, and stops at the first confirmed one. Payloads that could change data or delay the server are only sent with `intrusive`.

## Findings and evidence

| Tool | Actions | Notes |
| --- | --- | --- |
| `riftor_finding` | `add`, `list`, `update`, `remove`, `template` | Findings by agents always wait for [your review](/guides/findings-review/). `template` returns a starting point for `xss`, `sqli`, `ssrf`, `idor`, `rce` or `auth_bypass`. |
| `riftor_evidence` | `save`, `attach`, `list`, `read`, `from_caido` | Receipts in the [evidence chain](/concepts/evidence-chain/). `save` writes `content` to `poc/<filename>` and stores it. `attach` stores an existing file. `list` shows which receipts exist and `read` returns what one of them captured, both **untrusted**. |
| `riftor_notes` | `add`, `list`, `remove` | Agents can only remove their own notes. |
| `riftor_report` | `format`, `outputPath`, `write` | Writes a [redacted report](/guides/reports/) into the workspace. |

## Working with other agents

| Tool | Actions | Notes |
| --- | --- | --- |
| `riftor_machines` | `list` | Machines, their status and their verified tools. |
| `riftor_delegate` | `role`, `task`, `title`, `assetIds` | Starts another agent that reports back. It runs on the same machine and with the same provider as the agent that starts it. |
| `riftor_sessions` | `list`, `children`, `status`, `read`, `send`, `settle`, `archive` | Agents can read every session in the engagement, but only guide, settle or archive those below them. |

An agent is told when one it started has finished a turn. It doesn't need to wait or ask for the status.

## Outside Riftor

If you load the extension without a control plane, `riftor_finding`, `riftor_notes` and `riftor_methodology` keep their data in memory until the agent exits. Tools that need the control plane say so. The `/riftor` command in `omp` or `pi` shows whether the agent is connected, and the current scope.
