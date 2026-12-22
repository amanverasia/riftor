---
title: Remote nodes
description: Run agents on other machines with riftor node join, Tailscale, or an SSH fallback.
---

Riftor can run sessions on machines other than the one hosting the control plane. There are two ways to connect them. Prefer `riftor node join`.

## Node join (outbound relay)

The remote machine runs a small daemon that opens an **outbound** WebSocket to the control plane at `/ws/node`. You need no SSH keys and no inbound ports on the remote box, so it works behind NAT. The daemon reconnects automatically.

### 1. Expose the control plane

Start the control plane so the remote machine can reach it. Over Tailscale:

```sh
riftor start --tailscale
```

`--tailscale` binds `0.0.0.0` and rejects any request that does not come from loopback or a Tailscale address (`100.64.0.0/10` and `fd7a:115c:a1e0::/48`) with HTTP `403`. Add `--serve` to also publish HTTPS through `tailscale serve`. Without Tailscale, point the node at any URL it can reach, but be careful: the control plane is only as private as the network path.

### 2. Mint a node join token

In **Node Fleet**, or from the CLI:

```sh
riftor node token create office-kali --expires-hours 168
```

The 168-hour expiry above is explicit. Without `--expires-hours`, the token does not expire automatically. Only the SHA-256 digest of a token is stored. Creating tokens needs an `admin` token.

### 3. Join from the remote machine

Install Riftor there (the standalone binary is enough, Bun is not needed), then run. Pass the token via the environment or stdin so it never appears in `ps` output or shell history:

```sh
RIFTOR_NODE_TOKEN=<rfn_token> riftor node join http://your-host.your-tailnet.ts.net:4777 --name office-kali
# or: printf %s '<rfn_token>' | riftor node join http://your-host.your-tailnet.ts.net:4777 --token-stdin --name office-kali
```

The daemon sends the join token in the WebSocket handshake `Authorization` header, never in the URL. Older daemons that still append `?token=` to `/ws/node` keep working — the control plane accepts both forms on that endpoint.

| Flag | Meaning |
| --- | --- |
| `--token-stdin` | Read the join token from the first line of stdin. |
| `RIFTOR_NODE_TOKEN` (env) | The join token, read from the environment. |
| `--token <rfn_...>` | The join token as a flag. Kept for compatibility; prefer stdin or the environment. |
| `--name <label>` | Machine name shown in Mission Control. |
| `--workdir <dir>` | Working directory on the node. Default in the help text is `~/.riftor-node`. |
| `--machine-id <id>` | Reuse a specific machine id. |

The daemon downloads the current extension bundle from the control plane, verifies which local tools actually run, and reports them. Mission Control then lists the machine in **Node Fleet** and the planner can dispatch workers there.

Manage tokens with `riftor node token list` and `riftor node token revoke <tokenId>`. Revoking a token disconnects its node immediately, including a connection that has not finished joining, and a node is disconnected when its token expires — neither can reconnect with that token.

To get rid of a node, remove its machine in **Node Fleet**. This stops its sessions, revokes its join token and ends the daemon.

### Network drops

Remote `omp` and `pi` sessions keep running locally on the node through brief network or Tailscale drops. When a node disconnects, Mission Control shows a `machine_offline` warning right away. If the node comes back within the grace window the warning clears. After the window (60 seconds by default) it escalates. With a [webhook](/guides/webhooks/) configured, you get a `machine.offline` alert.

Nothing gets lost in the meantime. The node keeps what its agents do until the control plane has received it, and catches up when the connection is back. The same goes for your answers to approvals. Only after a very long outage, older parts of a transcript can be missing, and the transcript then says so. Both sides notice within about a minute if a connection has died, for example because your laptop was asleep. Part of this happens on the node, so keep Riftor up to date there as well.

Stopping or restarting the control plane works the same way. Agents on remote nodes keep running, their scans go on, and their pending approvals stay pending. `riftor start` tells you how many there are when you stop it. After a restart, their sessions show `machine_offline` until the node reconnects. The node then reports which sessions it still runs: those are reattached and their output flows again, and the rest are marked lost with their approvals expired. If the node does not reconnect within the grace window, the waiting sessions escalate as above. Local sessions still stop on restart, because their agent processes ended with the server.

If you stop, settle, archive or delete a session while its node is offline, its agent ends as soon as the node is back.

### Token and machine binding

A join token is bound to one machine on its first connection. A later `node.hello` from that token asking for a different machine id is rejected and the socket is closed. A token that is not yet bound cannot claim a machine already bound to another active token, so to re-join an existing machine with a new token, revoke the old token first. Reconnecting with the same token and machine id works as before and replaces the old socket. If a second daemon connects with the same token, it takes over and the first one stops. Session frames from a node are ignored unless the session belongs to that node's machine.

### Readiness checks

Before you launch on a machine, probe it:

```sh
riftor machines probe <machineId>
```

The report says whether the machine is `READY`, `DEGRADED` (can launch, with warnings) or `BLOCKED`, which providers are installed and signed in, and whether sign-in has expired, with numbered remediation steps. It exits non-zero when blocked. Add `--no-auth` to skip the sign-in check, `--refresh` to bypass cached results and `--json` for machine-readable output.

Riftor runs each tool it finds to confirm it works, so a broken binary (for example the wrong `httpx`) is not advertised to agents.

## SSH fallback

For a host where you cannot install Riftor, register it as an agentless SSH machine:

```sh
riftor machines add kali-lab --ssh user@host --ssh-port 22 --identity ~/.ssh/id_ed25519 --workdir /tmp/riftor
```

Riftor stages the extension on the host and starts the agent over SSH with a reverse tunnel (`-R`) so the extension can call back to the control plane. After adding, it runs the same readiness check. Pass `--no-auth` to skip the sign-in probe. Adding a machine needs an `admin` token.

It uses your own `ssh` with its settings and keys, but can't answer questions. Before you add the host, connect to it once by hand to confirm its host key. If your key has a passphrase, load it into your `ssh-agent`.

Unlike on a node, an agent ends with its commands when the connection is lost. Choose **Resume** to start it again with its earlier context.

`riftor machines list` shows every machine.

## Tailscale helpers

`riftor tailscale` prints the Tailscale state, your reachable URLs and online peers. Online peers also appear in **Node Fleet** with a one-click prefill for adding an SSH worker.
