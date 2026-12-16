---
title: Troubleshooting
description: Find the cause of startup, connection, agent, node and browser problems from the message you see.
---

Start with `riftor doctor`. It checks the configuration, database, web UI, port, Tailscale and evidence, and suggests a fix for each problem it finds.

For `401`, `403`, `500` and damaged settings files, see [Access and privacy troubleshooting](/guides/access-troubleshooting/).

## Riftor doesn't start

| Message | Cause and fix |
| --- | --- |
| `Failed to start server. Is port 4777 in use?` | Riftor is probably running already: try `riftor status`. `riftor doctor` tells you if another program uses the port. In that case, choose a different one with `riftor start --port 4778`. |
| `Riftor cannot read … config.json` | The file is damaged. See [how to recover it](/guides/access-troubleshooting/#riftor-cannot-read--configjson). |
| The browser shows `API is running. Build web UI with …` | You run Riftor from source and the web UI isn't built yet. Run `bun run build`, then reload. |

## Commands can't reach the control plane

| Message | Cause and fix |
| --- | --- |
| `Cannot connect to …: connection refused` | Nothing is listening there. Start it with `riftor start`, or correct `--url`, `--host` or `--port`. |
| `Cannot resolve the control plane host` | The name is wrong, or your Tailscale connection is down. Check with `tailscale status`. |
| `Request to … timed out` | The host doesn't answer. Check the network and firewall. For a slow operation, allow more time with `--timeout 60`. |
| `Unauthorized (401)` | The token is missing, wrong, expired or revoked. Commands use `--token`, then `RIFTOR_AUTH_TOKEN`, then `~/.riftor/config.json`. |

## An agent doesn't start or stops with an error

Open the session in **Ops Console**: the message is above the transcript or the last entry in it. Then check the machine under **Node Fleet**, or with:

```sh
riftor machines list
riftor machines probe <machineId> --refresh
```

| Message | Cause and fix |
| --- | --- |
| `No agent runtime installed` | Neither `omp` nor `pi` is on the `PATH` of that machine. Install one of them, then probe again. |
| `Executable not found in $PATH`, `no such file or directory` | The agent isn't installed on that machine, or the user who runs Riftor there can't find it. Install it, or correct the `PATH`, then probe again. |
| `Remote node "…" is offline` | The control plane has no connection to that machine. See [A node doesn't connect](#a-node-doesnt-connect). |
| `Machine not found` | The machine was removed, so its sessions can't continue. Start a new session on another machine. |
| `Host key verification failed`, `Permission denied (publickey)` | Riftor starts `ssh`, but can't answer its questions. Connect to the machine once by hand to confirm its host key, and load a key that has a passphrase into your `ssh-agent`. |
| `The agent exited with code …` | The text after it comes from the agent and usually says why. If there is none, start `omp` or `pi` on that machine by hand to see what happens. |
| `No default model selected`, `… has no working model credentials` | The agent is installed but not signed in. Run `omp` or `pi` on that machine and use `/login`, or set a provider API key where the agent runs. |
| `… credentials have expired`, `Provider authentication failed` | Sign in again in the same way, probe with `--refresh`, then select **Resume** in the session. |
| `Engagement budget exceeded` | The session waits for your decision. See [Budgets](/guides/budgets/). |
| `scope_unavailable` | The agent can't load the engagement's scope, so it won't contact any target without your approval. The connection between the machine and the control plane is usually down. |

On a remote node, the agent uses the environment in which you started `riftor node join`. An API key that you set on the control plane doesn't reach it.

## A node doesn't connect

`riftor node join` says why it can't connect. It ends immediately if the token is refused, and otherwise keeps trying for 15 seconds.

| Message | Cause and fix |
| --- | --- |
| `No control plane answers at …` | The node can't reach that address. Check that both machines are in your Tailnet (`tailscale status`), and that the control plane was started with `riftor start --tailscale`. Without it, Riftor only listens on its own machine. |
| `Forbidden: Tailscale/loopback access only` | The request didn't come through Tailscale. Use the Tailscale name or address from `riftor tailscale`. |
| `The control plane refused the join token` | It is wrong, expired or revoked. Run `riftor node token list` on the control plane to check, and `riftor node token create` for a new one. |
| `Node token is bound to a different machine`, `Another node connected with the same join token` | A token belongs to the first machine that uses it. Create one token for each machine. |
| `… answers, but the WebSocket connection failed` | A proxy between the two machines probably blocks WebSockets. Connect without it, or allow them for `/ws/node`. |
| `There is no Riftor control plane at …` | Another web server answers there. Compare the address and port with the join command. |

### A connected node goes offline

| Message | Meaning |
| --- | --- |
| `Remote node disconnected — waiting for reconnect` | The connection dropped. Agents on the node keep running, and the session continues when the node is back. |
| `Remote node offline past reconnect window` | It has been gone for more than a minute. Check that the machine is running and that `riftor node join` is still active on it. |

The terminal of the node also shows when the connection is lost and when it is back. See [Network drops](/guides/remote-nodes/#network-drops) for what happens to sessions meanwhile.

## Tailscale

| Message | Cause and fix |
| --- | --- |
| `the Tailscale CLI was not found` | Install [Tailscale](https://tailscale.com/download), or start without `--tailscale` if you only need local access. |
| `Tailscale is not running` | Run `tailscale up`. You don't need to restart Riftor. |
| `Tailscale Serve: warning` | `--serve` couldn't publish HTTPS, often because HTTPS certificates are turned off for your Tailnet. The rest of the message says why. Plain HTTP over Tailscale still works. |

## The Riftor Browser

| Message | Cause and fix |
| --- | --- |
| `Chromium runtime is not installed`, `No Chromium runtime found on this machine` | Approve the installation when an agent asks for it, or run `riftor browser install` on that machine. |
| `… the browser harness is supported on the local machine and connected remote node daemons` | The session runs on an SSH machine, which can't host the browser. Connect the machine with `riftor node join` instead. |
| A page stays blank or says it was blocked | The page, or something it loads, is out of scope or on a private address. See [Network pinning](/guides/browser/#network-pinning). |

`riftor browser status` shows which browser a machine would use.

## Still stuck?

[Open an issue](https://github.com/amanverasia/riftor/issues) with the output of `riftor version` and `riftor doctor`, the message you see and what you did before it appeared. Remove names, targets and tokens first. If it may be a security problem, [report it privately](https://github.com/amanverasia/riftor/security/advisories/new).
