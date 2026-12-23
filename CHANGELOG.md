# Changelog

This page highlights changes that affect users and contributors. See
[GitHub Releases](https://github.com/amanverasia/riftor/releases) for the full
history, release artifacts and checksums.

## Unreleased

### Installer and updates

- The install directory must now be dedicated to Riftor. The installers and
  `riftor update` write a `.riftor-install` marker, refuse shared directories
  such as `$HOME` or `~/.local/bin` and existing non-empty directories that
  are not a Riftor install, and preserve other files kept in the install
  directory. Installs from before the marker are recognised by their payload
  files and keep updating.
- Source-checkout updates install dependencies with a frozen lockfile.
- `riftor doctor` honours `RIFTOR_PORT` and `RIFTOR_DB_PATH`, and an invalid
  `RIFTOR_PORT` is rejected up front with a clear error instead of failing
  later at bind time.
- Version comparison orders prereleases by semver rules, so for example
  `1.8.0-rc.10` is newer than `1.8.0-rc.2`.

### CLI

- `riftor machines add` takes `--ssh-port` for the SSH port. `--port` is only the
  control-plane connection flag now, so adding an SSH machine on a non-default port
  works without also passing `--url`. Old scripts passing the SSH port as `--port 2222` will now target control-plane port 2222 and fail to connect; use `--ssh-port 2222`.
- `riftor browser install --json` and `riftor browser status --force` are rejected
  instead of silently ignored, and the `riftor approvals` help shows `--json` as
  list-only.
- Missing flag values and `--flag=false` forms are no longer silently
  misread: for example `riftor share create --engagement` with no ID errors
  instead of minting an unpinned token.
- `riftor approvals` with a misspelled subcommand errors with usage instead
  of silently listing pending approvals.

### Reliability

- One corrupt `running_scans` row no longer prevents startup: the row is
  quarantined, its goal is visibly halted, and the log names the goal.
- The telemetry Worker enforces its body-size limit while streaming, in
  bytes, so chunked requests cannot bypass it.
- A malformed percent-encoding in an engagement path returns 400 instead of
  500.
- `riftor_probe` refuses parameter names that would make curl read a local
  file (`@`-leading header params, `@` in query/body params), matching the
  `riftor_http` guards.

### Contributors

- The release workflow fails early if the git tag does not match the package
  versions.

### Fixes

- The bash scope gate no longer skips heredoc bodies fed to an interpreter
  or shell (`bash <<EOF`, `python3 - <<EOF`): hosts inside them are checked
  against scope like any other command. Heredocs written to a file by a
  non-executing command such as `cat` are still skipped.
- Burp calls now DNS-check their destinations on the control plane: an
  in-scope hostname resolving to a loopback, private or metadata address is
  blocked unless that address itself is explicitly listed in-scope by
  IP/CIDR, matching the other network paths, and a destination that cannot
  be resolved is blocked (fail closed). Check-to-connect rebinding through
  Burp's own resolver remains a residual risk.
- Stopping, settling or archiving a session now revokes its session token
  even when no live runtime exists (for example after a control-plane
  restart before the node reconnects), and cached session tokens are
  revalidated on use instead of staying valid until the process restarts.
- Two Riftor processes starting at the same time against a fresh data
  directory no longer race on the master token: exactly one config is
  created and the other start adopts its token instead of overwriting it.
- Revoking a node join token now disconnects its node immediately, including a
  connection that has not finished joining, and a connected node is
  disconnected when its token expires instead of staying connected past the
  deadline.
- Burp proxy history, scanner issues, active-editor and Repeater-tab tools
  now require an
  unscoped token, like Caido proxy history: engagement-pinned and session
  tokens get `403` instead of reading or writing Burp project state
  that spans every engagement. Other Burp tools are unchanged.
- `riftor_http` request values can no longer make curl read local files: an
  `@`-leading body is sent literally, a header starting with `@` is refused,
  and a cookie without `=` is refused instead of being read as a cookie-jar
  file. Pass cookies as `name=value` and headers as `Key: Value`.
- `riftor attach` no longer loses output or approvals emitted while the transcript is
  loading, surfaces approvals already pending for the session, survives malformed live
  frames, and reports and reconnects after a dropped connection instead of silently
  going quiet.
- Interrupting `riftor tui` while it is still starting no longer leaves the terminal in
  raw mode or the alternate screen, or keeps the process alive.
- A slow bracketed paste into `riftor tui` can no longer be cut short by the escape-key
  timer and have its remainder act as key presses, so pasted text cannot answer an
  approval, cancel or stop a session, or quit.
- Browser contexts returned by a remote node can no longer claim another
  engagement, session or machine, or use a crafted context id to write
  screenshot evidence outside the evidence directory. Identity is pinned by
  the control plane, invalid or colliding context ids are refused, and
  screenshot filenames are server-generated.

### Mission Control

- Returning to a backgrounded Mission Control tab now reconnects the live
  connection even if it dropped and automatic retries ran out while the tab
  was hidden. Before, the disconnected banner stayed until you clicked
  reconnect.

### Documentation

- Install docs corrected: source checkouts upgrade with
  `bun run riftor update` (a bare `riftor` would update a standalone install
  instead), the Node/Bun installer steps now clone the repository first, and
  Linux arm64 users are pointed at a package-manager Chromium or
  `RIFTOR_BROWSER_PATH` instead of a managed-Chromium retry that can never
  succeed. The shell installer's Chromium failure note says the same on
  Linux arm64.

## [1.14.0](https://github.com/amanverasia/riftor/releases/tag/v1.14.0) — 2026-12-17

### Terminal dashboard

- `riftor tui` shows a live dashboard in the terminal, next to Mission Control. Its overview
  lists what needs you in the order of the Attention Queue, and its agents window shows up
  to four sessions with their live transcripts. Answer approvals, and steer, cancel, stop or
  resume sessions from the keyboard. Viewer tokens can only look. The findings, surface,
  fleet, log and report windows link to Mission Control for now. See
  [Terminal dashboard](https://docs.riftor.dev/guides/terminal/).

### Documentation

- The README is a short overview now. Installation, setup and reference are on
  [docs.riftor.dev](https://docs.riftor.dev). Some pages there were corrected: which tools
  mark target output as untrusted, how the methodology checklist gets ticked, and what
  happens while a provider is briefly overloaded.

## [1.13.1](https://github.com/amanverasia/riftor/releases/tag/v1.13.1) — 2026-12-16

### Usage data

- A day on which usage data was off, even for a part of it, is never sent. After you turn
  it back on, the first daily summary covers the next day. See
  [the rule](https://docs.riftor.dev/reference/telemetry/#turn-it-back-on).
- Daily summaries no longer get stuck if a model cost, for example, exactly $0.29. Riftor
  took such an amount for an error and held back that day and the ones after it.
- Sessions that don't report their model appear once in a daily summary. Their tokens used
  to be counted under another name than their starts.
- The preview shows the next summary in the queue. If there is none, it shows yesterday's
  counts and says that it's an example.
- `riftor telemetry` stops with an error if `--data-dir` is there without a directory. It
  used to read or change the default installation instead.

### Mission Control

- Small text is easier to read in both themes: muted text, warnings, errors, and the
  labels of red and yellow buttons.
- The cards in **Settings → Appearance** show the colors of their own theme. Both used to
  show those of the current one.
- If you choose a view in the menu on a phone, the keyboard and screen readers continue
  in that view instead of at the menu button.
- **Review in Settings** in the usage data notice always takes you to the setting. It did
  nothing if Settings was open already.
- The loading and connection indicators stand still if your OS asks for reduced motion.
- Transcripts show code blocks with Windows line breaks, links with parentheses, numbered
  lists that start later than 1, and table cells with a `|` as they were meant.

### Websites

- Commands on riftor.dev wrap on small screens. They were cut off, and not every browser
  let you scroll them with the keyboard.
- The figure that walks along the bottom of riftor.dev no longer catches clicks that are
  meant for the page.
- On very wide screens, riftor.dev no longer stacks its columns like on a phone.

### For contributors

- Running from source needs Bun 1.4.2 or newer, the version that CI uses. The tests didn't
  start with older ones.
- The page of a CI run shows the coverage that decides whether it passes.

## [1.13.0](https://github.com/amanverasia/riftor/releases/tag/v1.13.0) — 2026-12-16

- Riftor can be installed with Homebrew. The old command failed, because Homebrew no
  longer installs formulas from a URL, and our formula didn't install the `riftor`
  command. See [the new commands](https://docs.riftor.dev/getting-started/install/#homebrew).
  `riftor update` uses them as well.
- The installers and `riftor update` try up to five times if a download breaks off. They
  used to give up right away.
- If you abort a turn right after it has started, it's no longer reported as failed.

## [1.12.0](https://github.com/amanverasia/riftor/releases/tag/v1.12.0) — 2026-12-16

Riftor is now licensed under the [Apache License 2.0](LICENSE). Release archives
include a copy.

**When you update:**

- Please update soon, because this version fixes security problems. A malformed message
  from a node could end Riftor, and a removed node kept its access. An approval could
  hide a part of its command. A cURL command made from captured traffic could run a part
  of that traffic in your shell.
- Update your nodes as well. Older ones still work, but some fixes are on their side.
- If you use the API or MCP from your own scripts, read the next section first.

### Changes to the API and MCP

- **API and MCP change:** evidence lists, engagement snapshots and
  `evidence.created` no longer include captured requests and responses. Use
  `GET /api/engagements/<id>/evidence?ids=<id>` or the new `riftor_evidence_get`
  tool. `GET /api/sessions/<id>/messages` returns one page and a `nextBefore`
  cursor. See the new [REST API reference](https://docs.riftor.dev/reference/rest-api/).
- **API and MCP change:** a field of the wrong type, an unknown value or broken JSON
  is now refused with a message that names the field. Some were accepted before:
  `"approved": "false"` as text approved a request, and `"mode": "Strict"` turned
  strict scope off.
- Failures such as an agent that isn't installed, a node that is offline or a session
  that isn't running no longer count as server errors. They have the HTTP status `502`,
  `503` or `409` instead of `500`.
- API JSON and report downloads opt out of caching. Unexpected HTTP 500 errors
  return a request ID instead of private exception text.

### Agents and sessions

- Sessions with `pi` no longer seem to work forever after a turn with several screenshots
  or a lot of output. Riftor missed the end of a turn if it was larger than 4 MB.
- If the provider is overloaded for a moment, or a conversation gets too long for the
  model, the agent goes on by itself, and Riftor now waits for that. It used to show an
  error, stop the scan, and tell the orchestrator that the agent had failed. The session
  says if its agent is trying again or summarizing the conversation.
- If an agent looks at an image, the transcript says `[Image]` instead of showing its data.
- When an agent can't start or ends by itself, Riftor shows the reason it gave, such as
  `No default model selected`. It used to say `RPC process exited (1) before completing
  rpc_…`, and the reason was only in the transcript.
- **Stop** also ends the commands that the agent is running. Some used to go on without
  anyone seeing it, such as a scan in the background. Quitting Riftor with Ctrl+C left
  them running as well. Closing its terminal now works the same way as Ctrl+C.
- Aborting a turn no longer marks the session as failed. If it was the first agent of a
  scan, the scan stops, and an orchestrator is told that the work isn't finished.
- Aborting a turn also ends a recon scan when you use `pi`.
- After a crash of Riftor, idle sessions are marked as stopped like the others, so you can
  resume them. They still looked idle, but refused every prompt.
- A prompt sent through the API while an agent works waits for the end of the turn. It
  used to fail, and marked the session as failed too.
- A session shows the thinking level that its agent really uses. Agents adjust it to the
  model without saying so, and it can change when you switch the model.
- Riftor works better with `pi` only. Agents that were started by another agent always
  used `omp`, even if it wasn't installed. They now use the same one as the agent that
  starts them. On machines with only `pi`, it's also the default for new sessions.
- A session no longer starts or resumes on the local machine when its own machine was
  removed. It now says that the machine wasn't found.

### Scans and their results

- Agents get reliable results from `riftor_recon`. A batch used to show the results of
  its scans under the wrong headings. Errors were hidden or reported as a missing
  program, and a scan that was cut off after 3 minutes looked complete. Agents can now
  give a scan up to an hour. Targets with a self-signed certificate work, and so does
  `httpx` on Kali.
- The methodology checklist only marks automatic checks as done if they worked. A port
  scan used to count even if `nmap` had failed, was missing or had been cut off.
- The goal of a scan is marked as completed once its last agent has finished, and as
  blocked if one fails or is stopped. It used to stay in progress forever. Your earlier
  scans are marked as completed when you update, because nobody recorded how they ended.
- A scan on a remote node goes on after a restart of Riftor. It used to stop without a
  word after the agent that was running. A scan that ended together with Riftor now says
  so, and its goal is marked as blocked.
- A scan stops if an agent ends in the middle of its work. If the agent didn't report an
  error, the next one used to start anyway. It also stops if you refuse to exceed the
  budget, where it used to wait forever.
- When an agent can't start, its goal is marked as blocked with the reason. It
  used to stay in progress.
- The Dashboard shows the goal that is being worked on, and why a goal is blocked. It
  used to show the first one forever, even if that never started.

### Remote nodes and SSH machines

- Removing a machine stops its sessions. If it's a node, this also revokes its join token
  and ends it. It used to stay connected without being visible, its agents went on, and
  it was back in the list after the next restart.
- Agents on nodes need much less bandwidth. They sent their whole answer again with every
  word, and every image that they looked at. Update your nodes to benefit.
- Sessions on machines added with `riftor machines add --ssh` work. They never started
  before, and failed with `mkdir: missing operand`. They also use the keys in your
  `ssh-agent` and the model you chose, and keep tokens and API keys out of the process
  list. When you stop one or the connection is lost, the agent ends with its commands.
- **Stop** now always ends an agent on a remote node. If the node was offline at that
  moment, the agent used to keep running unnoticed after the node came back. The same
  applies to settling, archiving and deleting a session.
- Agents on remote nodes survive a normal restart of the control plane, including
  their approvals and tools. Their sessions used to be marked as stopped, while the
  agents kept running without anyone being able to see or control them.
- Nothing gets lost anymore if the connection to a node dies unnoticed, for example while
  your laptop is asleep. The end of a turn, a question or your answer to it could
  disappear. The session then seemed to work forever, and everything that waited for it
  did too. Update your nodes as well, because they now keep everything until Riftor has
  received it.
- If an agent on a node ends while the node is offline, its session shows the reason. And
  if it's still working after a long outage, the session no longer shows it as idle.
- A failed session on a remote node can be resumed after the node was restarted.
  **Resume** did nothing before.
- If an agent can't start on a remote node, the reason appears immediately. It used
  to take 20 seconds, and then the node looked offline.
- `riftor node join` says why it can't connect, for example because of a refused
  token or an unreachable address. It also reports lost connections, and stops when
  its token is revoked.
- Two nodes with the same join token no longer take the connection from each other
  every second: the newer one keeps it. A node that reconnects is no longer shown as
  offline until its next heartbeat.
- `acp` is no longer offered for sessions on remote nodes, where it could never start.
  `omp` and `pi` work there.

### Approvals and privacy

- An approval can't hide a part of its command anymore. Control characters could erase
  it in a terminal, and others could reverse the order in which it is shown. Both now
  appear as codes such as `\u001b`. The same protects everything else the CLI prints,
  so a response from a target can no longer fill your clipboard.
- An approval is closed when its session is stopped, settled, archived or deleted, or
  when its agent crashes. It used to stay open, asking for a decision that nobody was
  waiting for. Aborting a turn now also releases an agent that waits for one.
- A pending approval no longer drops out of Mission Control after 100 newer ones.
- Evidence that agents read back is marked as untrusted target output.
- A cURL command made from captured traffic can no longer run part of that
  traffic in your shell.
- Redaction now also hides a cookie's value if it equals the cookie's name, and the
  values of names that start with an underscore, such as `_token`.
- Mission Control removes rejected tokens and hides private views after sign-out
  or a change of identity in another tab. Connection failures no longer retry
  indefinitely after a rejected sign-in.
- Security and privacy issues can be [reported privately](SECURITY.md).
- The configuration error message now explains that replacing the master token
  does not revoke separately issued access tokens.

### Engagements, evidence and reports

- A new engagement with the same name as a deleted one no longer works in its folder,
  where its agents could read the old reports. The dialog for deleting an engagement now
  says that its files stay on disk, and where.
- An engagement can be imported again if a session or finding was deleted before the
  export. Such archives were rejected with `unknown reference`. Archives made with
  earlier versions work too.
- Reports work again for findings that were saved with text in place of a list.
- Redacted reports no longer fail when an engagement has captured thousands of
  different tokens, and a hostile response can no longer stall the server while a
  report is created.
- Saving evidence or a large batch of assets no longer fails now and then in big
  databases. Two ids could be the same, so new ones are four digits longer.
- The Caido integration works with Caido 0.56 and later, which rejected Riftor's
  request list. Captured requests and responses are saved as text instead of
  base64, so they are readable and redaction can find the secrets in them.
- Mission Control says why Caido isn't connected, for example because it refused the
  token or another program answers at that address. It only said **Disconnected**.

### Mission Control

- Streaming agent output no longer slows down the rest of Mission Control.
  A token now updates only the transcript or dashboard card that shows it.
- Long transcripts and large captures load much faster. Transcripts open at the
  newest 200 messages, with **Load earlier messages** for the rest, and receipts
  load what they captured when you open them. Mission Control also fills in
  transcript messages it missed while offline.
- Mission Control notices a connection that died without closing, for example
  after sleep, and reconnects. It used to keep showing **Live**.
- Mission Control no longer misses updates after its connection stalled, for
  example on a phone in the background. It reconnects and loads the current
  state. Live updates and the extension sent to nodes are compressed.
- Failed saves, launches and checks now show the reason next to the control
  instead of doing nothing. Scope and noise profile are saved together.
- The browser mirror pauses in background tabs, no longer shows frames out of
  order, and sends scrolling as a few requests instead of one per wheel event.
- Copy buttons work on plain-HTTP Tailnet addresses.
- Mission Control keeps keyboard focus in the top dialog, labels the engagement
  selector and announces transcript updates to screen readers. `Tab`, `Shift+Tab`
  and `Escape` now leave the browser viewport.
- Screen readers can identify the selected appearance. The sidebar theme button
  now follows OS changes, and mobile visitors can change themes on the docs
  homepage and 404 page. The website menu closes when keyboard focus leaves it,
  and the website now syncs theme changes across open tabs.
- Mission Control keeps the usage notice in sync with opt-outs, distinguishes
  unavailable settings from a confirmed opt-out and lets you retry failed previews.

### Command line, monitoring and documentation

- An unexpected error no longer ends Riftor, and all agents on its machine with it. A
  single malformed message from a node was enough. Such errors are now logged, without
  their text, because that can contain private data. The same goes for `riftor node join`.
- A full disk no longer ends Riftor. What agents do in the meantime is saved once there is
  space again.
- The CLI starts about three times as fast. Over the network, Mission Control and
  API responses are compressed, and browsers keep files that an update didn't
  change. The extension sent to remote nodes is a third smaller.
- `GET /api/health` now checks the database and reports uptime. The new
  `GET /api/metrics` counts requests, sessions and connections, and
  `riftor start --log-requests` logs each request without private details. See
  [Monitoring and logs](https://docs.riftor.dev/guides/monitoring/).
- In release binaries, the log entry for an HTTP 500 says where it failed. The
  locations used to be empty.
- The CLI help no longer suggests that access and node tokens expire by default.
- New guides explain how to [manage engagements and sessions](https://docs.riftor.dev/guides/engagements-and-sessions/)
  and [find the cause of common problems](https://docs.riftor.dev/guides/troubleshooting/).
  A new reference lists the [tools agents can use](https://docs.riftor.dev/reference/agent-tools/).
- The docs clarify telemetry opt-out, token lifetimes and which reports show
  evidence integrity. Pages now show the date of the last committed edit.
- The public sites serve fonts locally and improve keyboard navigation,
  contrast and theme selection. The docs theme can follow the system again.

### Development

- `bun run test` isolates test files and cleans up temporary files after the run.
  CI now runs the suite on macOS as well as Linux.
- The workspace typecheck includes repository scripts and Playwright tests, and
  every project checks exact optional properties.
  The site workflows check Astro pages before building.
- `bun install` in this repository always uses npm itself. A mirror from someone's
  own settings could end up in `bun.lock`, and from there in CI and release builds.
  New dependency versions are only picked once they are three days old.

## [1.11.0](https://github.com/amanverasia/riftor/releases/tag/v1.11.0) — 2026-12-09

See the [release notes](https://github.com/amanverasia/riftor/releases/tag/v1.11.0)
for the changes shipped in this version.
