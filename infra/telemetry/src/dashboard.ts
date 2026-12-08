export interface DashboardModel {
  provider: string;
  model: string;
  sessionsStarted: number;
  costUsd: number;
}

export interface DashboardSnapshot {
  generatedAt: string;
  live: { installs: number; withRunningSessions: number; withOnlineNodes: number };
  active: { day: number; week: number; month: number };
  versions: { key: string; installs: number }[];
  models: DashboardModel[];
}

const count = new Intl.NumberFormat("en-US");
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const timestamp = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium", timeStyle: "short", timeZone: "UTC",
});

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function chart(rows: { name: string; value: number }[], empty: string): string {
  if (rows.length === 0) return `<p class="muted">${empty}</p>`;
  const max = Math.max(1, ...rows.map(({ value }) => value));
  return `<ul class="chart">${rows.map(({ name, value }) => `
    <li><span>${escapeHtml(name)}</span><strong>${count.format(value)}</strong>
      <meter aria-hidden="true" min="0" max="${max}" value="${value}"></meter></li>`).join("")}</ul>`;
}

function dashboard(snapshot: DashboardSnapshot, now: number): string {
  const { generatedAt, live, active, versions, models } = snapshot;
  const stale = now - Date.parse(generatedAt) >= 2 * 60 * 60 * 1000;
  const runtimeSessions = new Map<string, number>();
  for (const { provider, sessionsStarted } of models) {
    runtimeSessions.set(provider, (runtimeSessions.get(provider) ?? 0) + sessionsStarted);
  }
  const runtimes = [...runtimeSessions].filter(([, value]) => value > 0)
    .sort(([a, aValue], [b, bValue]) => bValue - aValue || a.localeCompare(b))
    .map(([name, value]) => ({ name, value }));
  const metrics = [
    ["Recent installs", live.installs, "Heartbeat in the 10 minutes before this snapshot"],
    ["Active today", active.day, "Current UTC day"],
    ["Active this week", active.week, "Last 7 UTC days"],
    ["Active this month", active.month, "Last 30 UTC days"],
  ] as const;

  return `
    <p class="muted">Snapshot at <time datetime="${escapeHtml(generatedAt)}">${timestamp.format(new Date(generatedAt))} UTC</time>
      ${stale ? " · Refresh overdue" : ""}</p>
    <dl class="metrics">${metrics.map(([name, value, detail]) => `<div class="box">
      <dt>${name}</dt><dd>${count.format(value)}</dd><dd class="muted detail">${detail}</dd>
    </div>`).join("")}</dl>
    <p class="muted">Among recent installs, ${count.format(live.withRunningSessions)} reported running sessions and
      ${count.format(live.withOnlineNodes)} reported online nodes.</p>
    <div class="charts">
      <section class="box">
        <h2>Version adoption</h2>
        <p class="muted">Top 8 versions by installs over 7 UTC days. An install can appear under multiple versions.</p>
        ${chart(versions.map(({ key, installs }) => ({ name: key, value: installs })), "No heartbeats in this window.")}
      </section>
      <section class="box">
        <h2>Runtime usage</h2>
        <p class="muted">Sessions started by runtime in the 30-day rollup window.</p>
        ${chart(runtimes, "No session starts in this window.")}
      </section>
    </div>
    <section class="box models">
      <h2>Model usage</h2>
      <p class="muted">Session starts and cost in the 30-day rollup window. Values are self-reported and unverified.</p>
      ${models.length ? `<table aria-label="Model usage over the 30-day rollup window">
        <thead><tr><th scope="col">Model</th><th scope="col">Runtime</th>
          <th scope="col">Starts</th><th scope="col">Cost</th></tr></thead>
        <tbody>${models.map(({ provider, model, sessionsStarted, costUsd }) => `
          <tr><th scope="row">${escapeHtml(model)}</th><td>${escapeHtml(provider)}</td>
            <td>${count.format(sessionsStarted)}</td><td>${dollars.format(costUsd)}</td></tr>`).join("")}</tbody>
      </table>` : '<p class="muted">No model rollups in this window.</p>'}
    </section>`;
}

export function dashboardResponse(snapshot: DashboardSnapshot | null, now: number, status = 200): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
  });
  if (status === 401) headers.set("WWW-Authenticate", 'Basic realm="Riftor telemetry", charset="UTF-8"');
  const content = status === 401
    ? '<p>Sign in as <code>riftor</code> using the collector stats token as the password.</p>'
    : snapshot
      ? dashboard(snapshot, now)
      : '<p role="status">The first hourly snapshot is pending.</p>';
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Usage telemetry · Riftor</title>
  <style>
    :root { color-scheme: light dark; --bg: #fbfaf6; --panel: #f0eee6; --ink: #1a1822; --muted: #55525f; --edge: #1a1822; --rule: #cfcbbd; --amber: #a9680a; --bar: #0f766e; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #0c0c12; --panel: #14141d; --ink: #e8e6f0; --muted: #a7a5b7; --edge: #33304a; --rule: #2a2838; --amber: #f5b942; --bar: #5eead4; }
    }
    * { box-sizing: border-box; min-width: 0; }
    body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.65 ui-monospace, SFMono-Regular, Menlo, monospace; }
    .wrap { width: min(1120px, 92%); margin-inline: auto; }
    header { border-bottom: 2px solid var(--edge); padding-block: 14px; }
    header p { margin: 0; }
    .brand { color: var(--amber); font-size: 19px; font-weight: 700; letter-spacing: .1em; margin-right: 1rem; }
    main { padding-block: clamp(24px, 5vw, 60px); overflow-wrap: anywhere; }
    h1, h2 { margin: 0; letter-spacing: -.04em; }
    h1 { font-size: clamp(30px, 6vw, 56px); line-height: 1.1; }
    h2 { font-size: 19px; }
    .muted { color: var(--muted); }
    .metrics, .charts { display: grid; gap: 16px; margin-top: 24px; }
    .metrics { grid-template-columns: repeat(auto-fit, minmax(min(100%, 205px), 1fr)); }
    .charts { grid-template-columns: repeat(auto-fit, minmax(min(100%, 330px), 1fr)); }
    .box { background: var(--panel); border: 2px solid var(--edge); padding: 16px; box-shadow: 4px 4px 0 var(--edge); }
    dt { font-weight: 700; }
    dd { margin: 0; font-size: 32px; font-weight: 700; }
    .detail { font-size: 12px; font-weight: 400; }
    .chart { list-style: none; padding: 0; margin-bottom: 0; }
    .chart li { display: grid; grid-template-columns: 1fr auto; gap: 4px 12px; margin-top: 12px; }
    meter { grid-column: 1 / -1; width: 100%; height: 12px; accent-color: var(--bar); }
    meter::-webkit-meter-optimum-value { background: var(--bar); }
    meter::-moz-meter-bar { background: var(--bar); }
    .models { margin-top: 24px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 4px; border-bottom: 1px solid var(--rule); }
    th:nth-last-child(-n+2), td:nth-last-child(-n+2) { text-align: right; }
  </style>
</head>
<body>
  <header><p class="wrap"><strong class="brand">RIFTOR</strong> Private dashboard</p></header>
  <main class="wrap"><h1>Usage telemetry</h1>${content}</main>
</body>
</html>`, { headers, status });
}
