# Riftor

**Multi-machine red-team agent harness and mission control.**

Riftor runs your existing **`omp`**, **`pi`** and **ACP** coding agents as a red team, on this machine and on remote Kali or Linux workers. All of them share one engagement: its scope, an Asset Graph and an Exploration Graph, an OWASP methodology checklist and a tamper-evident SHA-256 evidence chain. You steer and review the work from the Mission Control web UI, a live terminal dashboard (`riftor tui`) or the `riftor` CLI.

It combines multi-machine agent orchestration, inspired by [T3 Code](https://github.com/pingdotgg/t3code) and [Herdr](https://github.com/herdrdev/herdr), with a structured offensive-security engine, inspired by [ARTEX](https://github.com/BaaRai/ARTEX).

**Documentation: [docs.riftor.dev](https://docs.riftor.dev)** · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md)

---

## What it does

- **Runs agents across machines.** A remote worker joins with `riftor node join`: an outbound WebSocket that needs no inbound port or SSH key and keeps sessions alive across short network drops. SSH works as well. See [Remote nodes](https://docs.riftor.dev/guides/remote-nodes/).
- **Orchestrates the work.** Run recon, testing and analysis as a pipeline, or let a planner agent delegate workers until it proves a goal. See [Engagements and sessions](https://docs.riftor.dev/guides/engagements-and-sessions/).
- **Keeps agents in scope.** Every tool and shell command that contacts a host is checked against the engagement's scope. Riftor's network tools refuse hosts that the scope doesn't allow. A shell command to such a host, a dangerous command or an exceeded budget waits until an operator allows or denies it. See [Scope and approvals](https://docs.riftor.dev/guides/scope-and-approvals/).
- **Gives agents security tools.** 17 `riftor_*` tools cover recon, HTTP requests, injection probes, a browser with saved logins, Burp Suite, findings and evidence. See [Agent tools](https://docs.riftor.dev/reference/agent-tools/).
- **Backs up what it finds.** Receipts go into a SHA-256 hash chain, every agent finding waits for human review, and reports are redacted by default in Markdown, HackerOne, JSON, SARIF, HTML and PDF. See [Findings review](https://docs.riftor.dev/guides/findings-review/) and [Reports and redaction](https://docs.riftor.dev/guides/reports/).
- **Works for a team.** Share Mission Control over Tailscale with `admin`, `operator` and read-only `viewer` tokens, get webhook alerts, set budgets, and move engagements between installs as archives. See [Access and RBAC](https://docs.riftor.dev/reference/access-rbac/).
- **Connects to your other tools.** Claude Code, Codex, T3 Code and other MCP clients can use Riftor through its MCP server at `/mcp`. See [MCP server](https://docs.riftor.dev/reference/mcp/).
- **Needs no Docker or Postgres.** Riftor is TypeScript on Bun, with SQLite in WAL mode.

---

## Quickstart

Install a release on macOS or Linux:

```bash
# Checksum-verified installer
curl -fsSL https://riftor.dev/install.sh | sh

# Or with Homebrew
brew tap amanverasia/riftor https://github.com/amanverasia/riftor
brew install amanverasia/riftor/riftor
```

You also need `omp` or `pi` installed and signed in. Then start the control plane:

```bash
riftor start
```

It listens on `http://127.0.0.1:4777`. In a terminal it prints a Mission Control link that carries your operator token. To look around without a real target, run `riftor engagements seed-sample` for a synthetic engagement. The [quickstart](https://docs.riftor.dev/getting-started/quickstart/) takes it from there.

Run `riftor doctor` to check an install, and `riftor update` to upgrade, whichever way you installed.

### From source

You need [Bun](https://bun.sh) 1.4.2 or newer:

```bash
bun install
bun run build
bun run riftor start
```

[Install](https://docs.riftor.dev/getting-started/install/) covers the other installers, release binaries and source checkouts.

---

## Documentation

- **Getting started:** [Introduction](https://docs.riftor.dev/getting-started/introduction/), [Install](https://docs.riftor.dev/getting-started/install/), [Quickstart](https://docs.riftor.dev/getting-started/quickstart/)
- **Running engagements:** [Mission Control tour](https://docs.riftor.dev/guides/mission-control/), [Terminal dashboard](https://docs.riftor.dev/guides/terminal/), [Engagements and sessions](https://docs.riftor.dev/guides/engagements-and-sessions/), [Remote nodes](https://docs.riftor.dev/guides/remote-nodes/), [Runtimes](https://docs.riftor.dev/guides/runtimes/), [Scope and approvals](https://docs.riftor.dev/guides/scope-and-approvals/), [Riftor Browser](https://docs.riftor.dev/guides/browser/), [Burp and Caido](https://docs.riftor.dev/guides/burp-caido/)
- **Results:** [Findings review](https://docs.riftor.dev/guides/findings-review/), [Reports and redaction](https://docs.riftor.dev/guides/reports/), [Archives](https://docs.riftor.dev/guides/archives/)
- **Operations:** [Webhooks and notifications](https://docs.riftor.dev/guides/webhooks/), [Budgets](https://docs.riftor.dev/guides/budgets/), [Monitoring and logs](https://docs.riftor.dev/guides/monitoring/), [Troubleshooting](https://docs.riftor.dev/guides/troubleshooting/)
- **Reference:** [CLI](https://docs.riftor.dev/reference/cli/), [Agent tools](https://docs.riftor.dev/reference/agent-tools/), [Access and RBAC](https://docs.riftor.dev/reference/access-rbac/), [MCP server](https://docs.riftor.dev/reference/mcp/), [REST API](https://docs.riftor.dev/reference/rest-api/), [Configuration files](https://docs.riftor.dev/reference/configuration/)
- **Concepts:** [Architecture](https://docs.riftor.dev/concepts/architecture/), [Security model](https://docs.riftor.dev/concepts/security-model/), [Evidence chain](https://docs.riftor.dev/concepts/evidence-chain/)

---

## Usage data

Release builds of the control plane send anonymous usage counts, such as the Riftor version and how many sessions ran on which model. They never send targets, scope, finding text, evidence, prompts, agent output or credentials. Remote nodes, the agent extension and builds from source send nothing.

Turn it off with `riftor telemetry off`, in **Settings → Usage data**, or with `DO_NOT_TRACK=1`. `riftor telemetry preview` shows exactly what would be sent. See [Telemetry and opt-out](https://docs.riftor.dev/reference/telemetry/).

---

## Authorized Use Notice

Riftor is designed exclusively for authorized security assessments, penetration testing, and bug bounty research within explicitly approved scopes. Operators remain solely responsible for obtaining authorization prior to testing any target.

---

## License

Riftor is licensed under the [Apache License 2.0](LICENSE). Contributions are accepted under the same license.
