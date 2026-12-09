---
title: Burp and Caido
description: Connect Burp Suite through its MCP server or Caido through its GraphQL API.
---

Riftor can pull in traffic from the proxy you already use. Both integrations are optional and configured in **Settings**.

## Burp Suite (MCP bridge)

The `riftor_burp` tool lets agents use your Burp Suite project through PortSwigger's **Burp MCP Server** extension: inspect proxy history and scanner issues, send requests through Burp, and create Repeater tabs.

### Configure

Set the URL and optional token in **Settings**, or with environment variables:

```sh
export BURP_MCP_URL=http://127.0.0.1:9876
export BURP_MCP_TOKEN=<your-burp-mcp-token>
```

Values saved from Settings go to `~/.riftor/secrets.json`. Environment variables take precedence. Saving updates the live connection with no restart. Riftor tries Streamable HTTP first and falls back to HTTP with SSE.

### Burp on a remote machine

If Burp runs on a worker, forward its MCP port to the control plane and point `BURP_MCP_URL` at the tunnel:

```sh
ssh -N -L 9876:127.0.0.1:9876 kali
```

### Agent tool

`riftor_burp` takes an `action`: `status` (connectivity), `tools` (list Burp's tools) or `call` (run one, with `toolName` and `argsJson`).

### Safety

- For calls tied to an engagement, Riftor checks destinations against that engagement’s scope, including loopback destinations. The server looks for URLs, `Host:` headers, IPv4 literals, and destination fields such as `host`, `targetHostname` and `baseUrl` throughout the arguments.
- Network calls return HTTP `403` when the arguments lack a recognizable destination or contain a malformed destination. Known local tools such as proxy history and scanner issue queries can run without a destination.
- Output returned to the agent is truncated and wrapped in untrusted nonce delimiters.
- `viewer` tokens get `403` on tool calls. Engagement-pinned tokens and session tokens cannot override the engagement.

## Caido

Riftor can read Caido's request history and attach requests as evidence.

### Configure

In **Settings**, set the Caido URL (default `http://127.0.0.1:8080`) and a Caido bearer token. Or set `CAIDO_URL` and `CAIDO_TOKEN`. Riftor talks to Caido's GraphQL endpoint.

### Use

- Browse and filter recent Caido requests in Mission Control.
- Attach a request to an engagement, optionally to a finding, as a `caido_request` evidence receipt with its raw request, raw response and a generated curl command. It joins the [evidence chain](/concepts/evidence-chain/). The engagement must exist (404 otherwise), the finding must belong to that engagement (404), and an engagement-scoped token can only attach into its own engagement (403). The same finding/asset ownership check applies to `POST /api/engagements/:id/evidence` and the MCP `riftor_evidence_add` tool.
- When an agent uses Caido sender tools (`caido_send_request`, `caido_batch_send`, `caido_edit_request`, `caido_race_window_send`), the extension scope-checks the target hosts first and asks you before allowing an out-of-scope, strict-unlisted, or private/loopback/metadata one (literal or DNS-resolved, unless explicitly in-scope). See [Scope and approvals](/guides/scope-and-approvals/#private-loopback-and-metadata-hosts).

Changing Caido settings needs an `admin` token.
