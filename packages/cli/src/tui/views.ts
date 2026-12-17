import type { AgentSession, ApprovalRequest, ExplorationNode } from "@riftor/contracts";
import type { TuiModel } from "./model.ts";
import { Screen, type Style } from "./screen.ts";
import {
  type ApprovalKey,
  type AttentionItem,
  agentRows,
  approvalKeys,
  attentionItems,
  coverage,
  currentGoal,
  engagementSessions,
  findingCounts,
  goalRows,
  machineKind,
  machineName,
  machineRuntimes,
  pendingApprovals,
  relativeTime,
  sessionApproval,
  sessionGlyph,
  sessionStatus,
  sessionTone,
  spend,
  type Tone,
} from "./select.ts";
import { clean, oneLine, pad, padStart, sliceWidth, textWidth, truncate, wrap } from "./text.ts";
import { type LineTone, transcriptTail } from "./transcript.ts";
import { type UiState, WINDOWS, webUrl } from "./ui.ts";

export const MIN_WIDTH = 60;
export const MIN_HEIGHT = 14;
/** The column with each message's time, in front of a transcript. */
const TIME_WIDTH = 6;

export interface ViewContext {
  model: TuiModel;
  ui: UiState;
  now: number;
  /** The control plane, for links to the web app. */
  baseUrl: string;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Segment = [text: string, style?: Style];

export const TONES: Record<Tone, Style> = {
  text: {},
  ok: { fg: "green" },
  warn: { fg: "yellow" },
  bad: { fg: "red" },
  info: { fg: "cyan" },
  accent: { fg: "magenta" },
  dim: { fg: "gray" },
};
const LINE_STYLES: Record<LineTone, Style> = {
  text: {},
  prompt: { bold: true },
  tool: { fg: "cyan" },
  result: { fg: "gray" },
  fail: { fg: "red" },
  dim: { fg: "gray" },
  thinking: { fg: "gray" },
  live: {},
};
const GRAY: Style = { fg: "gray" };
const BOLD: Style = { bold: true };
const SELECTED: Style = { inverse: true };
const BAR: Style = { bg: "green", fg: "black" };
const ACTIVE_TAB: Style = { bg: "black", fg: "green", bold: true };
const KEY: Style = { inverse: true };

function money(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function clock(now: number): string {
  const d = new Date(now);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** The end of `text` that fits into `width` columns, for input that scrolls with the cursor. */
function tail(text: string, width: number): string {
  if (textWidth(text) <= width) return text;
  const chars = [...text];
  let out = "";
  for (let i = chars.length - 1; i >= 0; i--) {
    const next = (chars[i] ?? "") + out;
    if (textWidth(next) > width - 1) break;
    out = next;
  }
  return `…${out}`;
}

function draw(screen: Screen, x: number, y: number, parts: Segment[], maxX: number): number {
  let col = x;
  for (const [text, style] of parts) {
    if (col >= maxX) break;
    col = screen.put(col, y, truncate(text, maxX - col), style ?? {});
  }
  return col;
}

function width(parts: Segment[]): number {
  return parts.reduce((sum, [text]) => sum + textWidth(text), 0);
}

function box(screen: Screen, r: Rect, style: Style, title?: string): void {
  if (r.w < 4 || r.h < 2) return;
  screen.put(r.x, r.y, `┌${"─".repeat(r.w - 2)}┐`, style);
  for (let i = 1; i < r.h - 1; i++) {
    screen.put(r.x, r.y + i, "│", style);
    screen.fill(r.x + 1, r.y + i, r.w - 2, 1);
    screen.put(r.x + r.w - 1, r.y + i, "│", style);
  }
  screen.put(r.x, r.y + r.h - 1, `└${"─".repeat(r.w - 2)}┘`, style);
  if (title) screen.put(r.x + 2, r.y, truncate(` ${title} `, r.w - 4), { ...style, bold: true });
}

/** A section's heading. The one the arrow keys work in is highlighted. */
function heading(screen: Screen, r: Rect, text: string, note: string, focused: boolean): void {
  if (focused) {
    screen.fill(r.x, r.y, r.w, 1, " ", SELECTED);
    draw(screen, r.x, r.y, [[` ${text}`, { ...SELECTED, bold: true }], [note ? `  ${note}` : "", SELECTED]], r.x + r.w);
    return;
  }
  const end = draw(screen, r.x, r.y, [[` ${text}`, BOLD], [note ? `  ${note}` : "", GRAY], [" "]], r.x + r.w);
  if (end < r.x + r.w) screen.put(end, r.y, "─".repeat(r.x + r.w - end), GRAY);
}

/** The rows of a list that fit in `room`, keeping `index` in view, and a note on the rest. */
export function listWindow(total: number, room: number, index: number): { start: number; shown: number; note: string } {
  const shown = Math.max(0, Math.min(total, room));
  const start = Math.min(Math.max(0, index - shown + 1), total - shown);
  const below = total - start - shown;
  const hidden = [start > 0 ? `↑${start}` : "", below > 0 ? `↓${below}` : ""].filter(Boolean).join(" ");
  return { start, shown, note: hidden ? `${hidden} more` : "" };
}

function countNote(count: number, ...notes: string[]): string {
  return [String(count), ...notes.filter(Boolean)].join(" · ");
}

function bar(done: number, total: number, size: number, tone: Tone): Segment[] {
  const filled = total > 0 ? Math.round((Math.min(done, total) / total) * size) : 0;
  return [
    ["█".repeat(filled), TONES[tone]],
    ["░".repeat(size - filled), GRAY],
  ];
}

// ── The frame: status line, key line and window bar ─────────────────────────

function statusLine(screen: Screen, ctx: ViewContext): void {
  const { model, now } = ctx;
  const pending = pendingApprovals(model).length;
  const approvals: Segment[] = pending > 0 ? [[` ${pending} approval${pending === 1 ? "" : "s"} `, { bg: "yellow", fg: "black", bold: true }], ["  "]] : [];
  const principal = model.principal;
  const viewer = principal?.role === "viewer";
  // Viewers always see that they can't change anything, however narrow the line gets.
  const readOnly: Segment[] = viewer ? [["read-only", TONES.warn], ["  "]] : [];
  const label: Segment[] = principal ? [[`${truncate(oneLine(principal.label), 20)}:${principal.role}`, viewer ? TONES.warn : GRAY]] : [];
  const who: Segment[] = viewer ? [...label, [" · ", TONES.warn], ...readOnly] : label.length > 0 ? [...label, ["  "]] : [];
  const connection: Record<typeof model.connection, Segment> = {
    live: ["● live", TONES.ok],
    connecting: ["◌ connecting", TONES.warn],
    reconnecting: ["◌ reconnecting", TONES.warn],
    "signed-out": ["✕ signed out", TONES.bad],
  };
  const time: Segment[] = [["  "], [clock(now)]];

  const head: Segment[] = [[" riftor ", { bg: "green", fg: "black", bold: true }], [" "]];
  const engagement = model.engagement;
  if (engagement) {
    head.push([truncate(oneLine(engagement.name), 32), BOLD], [" "], [`${engagement.scope.mode} ${truncate(oneLine(engagement.scope.target), 32)}`, GRAY]);
  } else {
    head.push(["no engagement", GRAY]);
  }
  const allMachines: Segment[] = [];
  for (const m of model.machines.length <= 4 ? model.machines : []) {
    const tone: Tone = m.status === "online" ? "ok" : m.status === "offline" ? "bad" : "warn";
    const age = m.status === "offline" ? ` ${relativeTime(m.updatedAt, now)}` : "";
    allMachines.push([`${m.status === "online" ? "●" : "○"} ${truncate(oneLine(m.name), 16)}${age}`, TONES[tone]], ["  "]);
  }
  const online = model.machines.filter((m) => m.status === "online").length;
  const machineCount: Segment[] = model.machines.length
    ? [[`● ${online}/${model.machines.length} online`, TONES[online === model.machines.length ? "ok" : "warn"]], ["  "]]
    : [];
  const money_: Segment[] = [];
  if (engagement) {
    const { spent, budget } = spend(model);
    if (budget !== undefined) {
      const share = Math.round((spent / budget) * 100);
      money_.push([`${money(spent)}/${money(budget)} ${share}%`, TONES[share >= 100 ? "bad" : share >= 80 ? "warn" : "text"]]);
    } else {
      money_.push([money(spent), GRAY]);
    }
  }
  const lefts = [allMachines, machineCount, []].filter((m, i) => i === 2 || m.length > 0).map((machines) => [
    ...head,
    ...(machines.length ? ([["  │ ", GRAY], ...machines] as Segment[]) : ([["  "]] as Segment[])),
    ...(money_.length ? ([["│ ", GRAY], ...money_] as Segment[]) : []),
  ]);
  // Drop the least useful parts until both sides fit: clock, sign-in label, then machines.
  const rights: Segment[][] = [
    [...approvals, ...who, connection[model.connection], ...time, [" "]],
    [...approvals, ...who, connection[model.connection], [" "]],
    [...approvals, ...readOnly, connection[model.connection], [" "]],
  ];
  const minimal = rights[rights.length - 1] ?? [];
  const left = lefts.find((l) => width(l) + width(minimal) + 1 <= screen.width) ?? lefts[lefts.length - 1] ?? head;
  const right = rights.find((v) => width(left) + width(v) + 1 <= screen.width) ?? minimal;
  const rightX = Math.max(0, screen.width - width(right));
  draw(screen, rightX, 0, right, screen.width);
  draw(screen, 0, 0, left, rightX - 1);
}

function windowBar(screen: Screen, ctx: ViewContext, y: number): void {
  screen.fill(0, y, screen.width, 1, " ", BAR);
  const slug = ctx.model.engagement ? oneLine(ctx.model.engagement.slug) : "riftor";
  let x = screen.put(0, y, ` [${truncate(slug, 24)}] `, { ...BAR, bold: true });
  WINDOWS.forEach((w, i) => {
    const active = i === ctx.ui.window;
    // An arrow marks windows that only point to the web app so far.
    x = screen.put(x, y, ` ${i}:${w.name}${active ? "*" : w.built ? "" : "↗"} `, active ? ACTIVE_TAB : BAR);
  });
  const help = " ? help  q quit ";
  if (x + textWidth(help) < screen.width) screen.put(screen.width - textWidth(help), y, help, BAR);
}

function hints(ctx: ViewContext): Array<[string, string]> {
  const { model, ui } = ctx;
  const write = model.canWrite;
  if (!model.engagement) return [["e", "engagements"], ["?", "help"], ["q", "quit"]];
  if (ui.window === 0) {
    const item = attentionItems(model)[ui.needsIndex];
    const approval = item?.approvalId ? model.approvals.find((a) => a.id === item.approvalId) : undefined;
    return [
      ["↑↓", "select"],
      ["enter", "open"],
      ...(ui.overviewFocus === "needs" && approval ? approvalKeys(model, approval).map(({ key, short }): [string, string] => [key, short]) : []),
      ["tab", ui.overviewFocus === "needs" ? "agent list" : "needs list"],
      ["1", "agents"],
      ["?", "help"],
    ];
  }
  if (ui.window === 1) {
    return [
      ["tab", "next pane"],
      ["↑↓", "pick"],
      ["enter", "show in pane"],
      ...(write ? ([["s", "steer"], ["c", "cancel turn"], ["x", "stop"], ["R", "resume"]] as Array<[string, string]>) : []),
      ["z", "zoom"],
      ["pgup/pgdn", "scroll"],
      ["?", "help"],
    ];
  }
  return [["0", "overview"], ["1", "agents"], ["?", "help"]];
}

function keyLine(screen: Screen, ctx: ViewContext, y: number): void {
  const { ui, model, now } = ctx;
  const W = screen.width;
  if (ui.confirm) {
    const session = model.sessions.find((s) => s.id === ui.confirm?.sessionId);
    draw(screen, 1, y, [[`Stop "${oneLine(session?.title ?? "this session")}" and the commands it runs? `, TONES.warn], ["y", KEY], [" to stop · any other key keeps it", GRAY]], W);
    return;
  }
  if (ui.input) {
    const input = ui.input;
    const label =
      input.kind === "prompt"
        ? `${input.steer ? "steer" : "prompt"} ${oneLine(model.sessions.find((s) => s.id === input.sessionId)?.title ?? "")}`
        : "answer";
    const hint = "  enter send · esc cancel";
    const prefix = `${truncate(label, Math.floor(W / 3))} › `;
    const room = Math.max(4, W - 2 - textWidth(prefix) - textWidth(hint) - 1);
    const end = draw(screen, 1, y, [[prefix, TONES.ok], [tail(input.text.replace(/\n/g, " ↵ "), room)], ["▌", TONES.ok]], W);
    if (end + textWidth(hint) < W) screen.put(W - textWidth(hint) - 1, y, hint, GRAY);
    return;
  }
  if (ui.toast && ui.toast.until > now) {
    screen.put(1, y, truncate(ui.toast.text, W - 2), TONES[ui.toast.tone]);
    return;
  }
  // The last hint, help, stays when the others don't all fit.
  const all = hints(ctx);
  const last = all[all.length - 1];
  // ` key ` and ` label` plus a gap of three; the last hint needs no gap.
  const cost = ([key, label]: [string, string]) => textWidth(key) + textWidth(label) + 6;
  let room = W - 1 - (last ? cost(last) - 3 : 0);
  const shown: Array<[string, string]> = [];
  for (const hint of all.slice(0, -1)) {
    if (cost(hint) > room) break;
    shown.push(hint);
    room -= cost(hint);
  }
  if (last && cost(last) - 3 <= W - 1) shown.push(last);
  let x = 1;
  for (const [key, label] of shown) {
    x = screen.put(x, y, ` ${key} `, KEY);
    x = screen.put(x, y, ` ${label}   `, GRAY);
  }
}

// ── Overview ───────────────────────────────────────────────────────────────

const ITEM_KIND: Record<AttentionItem["kind"], string> = {
  integrity: "chain",
  gate: "gate",
  error: "error",
  auth: "auth",
  blocked: "blocked",
  node: "node",
  review: "review",
  budget: "budget",
};

function moreLines(count: number): string {
  return `… ${count} more line${count === 1 ? "" : "s"}`;
}

/**
 * Keys with what they do, with the short labels when the long ones don't fit in `w` columns.
 * The short ones always fit: on the smallest terminal, approval boxes are 53 columns wide.
 */
function approvalKeyLine(keys: ApprovalKey[], w: number): Segment[] {
  const gap = 3;
  const line = (long: boolean) => keys.flatMap((k): Segment[] => [[` ${k.key} `, KEY], [` ${long ? k.label : k.short}${" ".repeat(gap)}`]]);
  const full = line(true);
  return width(full) - gap <= w ? full : line(false);
}

/** An approval in at most `maxLines` lines. Its title and keys always fit; its message gets the rest. */
function approvalBox(model: TuiModel, approval: ApprovalRequest, now: number, w: number, maxLines: number): { title: string; lines: Segment[][] } {
  const session = model.sessions.find((s) => s.id === approval.sessionId);
  const where = session ? `${oneLine(session.title)} @${oneLine(machineName(model, session.machineId))}` : "";
  const head: Segment[] = [[oneLine(approval.title), { ...TONES.warn, bold: true }], [`  ${where} · ${relativeTime(approval.createdAt, now)}`, GRAY]];
  const keys = approvalKeys(model, approval);
  const foot: Segment[] = keys.length === 0 ? [["Read-only: an operator or admin decides this.", TONES.warn]] : approvalKeyLine(keys, w);
  const options: Segment[][] =
    approval.kind === "agent_select"
      ? (approval.options ?? []).slice(0, Math.max(0, maxLines - 3)).map((option, i) => [[`${i + 1}. ${oneLine(option)}`, GRAY]])
      : [];
  const room = Math.max(0, maxLines - 2 - options.length);
  // Blank lines would take room from the message itself.
  const body = wrap(clean(approval.message).trim().replace(/\n\s*Allow anyway\?\s*$/i, ""), w).filter((line) => line.trim());
  const shown = body.length <= room ? body : body.slice(0, Math.max(0, room - 1));
  const lines: Segment[][] = [head, ...shown.map((line): Segment[] => [[line]])];
  if (shown.length < body.length && room > 0) lines.push([[moreLines(body.length - shown.length), GRAY]]);
  return { title: "approval", lines: [...lines, ...options, foot] };
}

function itemBox(item: AttentionItem, w: number): { title: string; lines: Segment[][] } {
  const lines: Segment[][] = wrap(oneLine(item.title), w).slice(0, 3).map((line) => [[line, TONES[item.tone]]]);
  if (item.from) lines.push([[truncate(`from ${oneLine(item.from)}`, w), GRAY]]);
  lines.push([[" enter ", KEY], [item.sessionId ? " open the session" : item.findingId ? " show where to review it" : " open", GRAY]]);
  return { title: ITEM_KIND[item.kind], lines };
}

function needsSection(screen: Screen, ctx: ViewContext, items: AttentionItem[], r: Rect): number {
  const { model, ui, now } = ctx;
  if (items.length === 0) {
    heading(screen, r, "needs you", "0", ui.overviewFocus === "needs");
    const chain = model.snapshot?.evidenceChain.valid ? " The stored evidence chain is verified." : "";
    const lines = wrap(`All clear: no approvals, blocked sessions, dropped nodes or findings to review.${chain}`, r.w - 2);
    lines.slice(0, r.h - 1).forEach((line, i) => screen.put(r.x + 1, r.y + 1 + i, line, TONES.ok));
    return Math.min(r.h, lines.length + 1);
  }
  const selected = items[Math.min(ui.needsIndex, items.length - 1)] ?? items[0]!;
  const approval = selected.approvalId ? model.approvals.find((a) => a.id === selected.approvalId) : undefined;
  // Heading, column titles, at least three rows of the list, a gap and the box's borders.
  const inner = Math.max(2, Math.min(9, r.h - 8));
  const detail = approval ? approvalBox(model, approval, now, r.w - 6, inner) : itemBox(selected, r.w - 6);
  const boxH = Math.min(detail.lines.length, inner) + 2;
  const listRoom = Math.max(1, r.h - 2 - boxH - 1);
  const { start, shown, note } = listWindow(items.length, listRoom, ui.needsIndex);
  heading(screen, r, "needs you", countNote(items.length, note), ui.overviewFocus === "needs");

  const fromW = Math.min(22, Math.floor(r.w * 0.25));
  const itemW = Math.max(10, r.w - 2 - 2 - 9 - fromW - 1 - 5);
  screen.put(r.x, r.y + 1, ` ${pad("", 2)}${pad("KIND", 9)}${pad("ITEM", itemW)} ${pad("FROM", fromW)} ${padStart("AGE", 4)}`, GRAY);
  for (let i = 0; i < shown; i++) {
    const index = start + i;
    const item = items[index];
    if (!item) continue;
    const y = r.y + 2 + i;
    const isSelected = index === ui.needsIndex && ui.overviewFocus === "needs";
    if (isSelected) screen.fill(r.x, y, r.w, 1, " ", SELECTED);
    const tone = isSelected ? SELECTED : TONES[item.tone];
    draw(
      screen,
      r.x,
      y,
      [
        [` ${item.glyph} `, tone],
        [pad(ITEM_KIND[item.kind], 9), tone],
        [pad(oneLine(item.title), itemW), isSelected ? SELECTED : {}],
        [" "],
        [pad(oneLine(item.from), fromW), isSelected ? SELECTED : GRAY],
        [" "],
        [padStart(relativeTime(item.at, now), 4), isSelected ? SELECTED : GRAY],
      ],
      r.x + r.w,
    );
  }
  const boxRect = { x: r.x + 1, y: r.y + 2 + shown + 1, w: r.w - 2, h: boxH };
  box(screen, boxRect, approval ? TONES.warn : GRAY, detail.title);
  detail.lines.slice(0, boxH - 2).forEach((line, i) => draw(screen, boxRect.x + 2, boxRect.y + 1 + i, line, boxRect.x + boxRect.w - 1));
  return 2 + shown + 1 + boxH;
}

function agentList(screen: Screen, ctx: ViewContext, r: Rect): void {
  const { model, ui } = ctx;
  const rows = agentRows(model);
  const archived = engagementSessions(model).filter((s) => s.status === "archived").length;
  const { start, shown, note } = listWindow(rows.length, r.h - 1, ui.agentIndex);
  heading(screen, r, "agents", countNote(rows.length, archived ? `${archived} archived` : "", note), ui.overviewFocus === "agents");
  if (rows.length === 0) {
    screen.put(r.x + 1, r.y + 1, truncate("No agents yet. Start a scan or a session from the web app.", r.w - 2), GRAY);
    return;
  }
  const costW = 7;
  const statusW = 13;
  // In a narrow list the role, then the machine, make room for the title.
  const roleW = r.w >= 72 ? 9 : 0;
  const machineW = r.w >= 58 ? Math.min(14, Math.floor(r.w * 0.18)) : 0;
  const titleW = Math.max(8, r.w - 8 - roleW - machineW - statusW - costW);
  for (let i = 0; i < shown; i++) {
    const index = start + i;
    const row = rows[index];
    if (!row) continue;
    const s = row.item;
    const y = r.y + 1 + i;
    const isSelected = ui.overviewFocus === "agents" && index === ui.agentIndex;
    if (isSelected) screen.fill(r.x, y, r.w, 1, " ", SELECTED);
    const plain = isSelected ? SELECTED : {};
    draw(
      screen,
      r.x,
      y,
      [
        [padStart(String(index + 1), 3), isSelected ? SELECTED : GRAY],
        [` ${sessionGlyph(s)} `, isSelected ? SELECTED : TONES[sessionTone(s)]],
        [pad(`${row.prefix}${oneLine(s.title)}`, titleW), plain],
        [" "],
        [pad(s.role, roleW), isSelected ? SELECTED : GRAY],
        [pad(oneLine(machineName(model, s.machineId)), machineW), isSelected ? SELECTED : GRAY],
        [" "],
        [pad(sessionStatus(s), statusW), isSelected ? SELECTED : TONES[sessionTone(s)]],
        [padStart(money(s.costUsd || 0), costW), isSelected ? SELECTED : GRAY],
      ],
      r.x + r.w,
    );
  }
}

function nodeGlyph(node: ExplorationNode): Segment {
  switch (node.kind) {
    case "goal":
      return ["goal", BOLD];
    case "fact":
      return ["fact", GRAY];
    case "hint":
      return ["hint", GRAY];
    case "finding":
      return ["★", TONES.accent];
    default:
      return node.status === "completed" || node.status === "proven"
        ? ["✓", TONES.ok]
        : node.status === "blocked"
          ? ["■", TONES.warn]
          : node.status === "in_progress"
            ? ["▶", TONES.ok]
            : ["·", GRAY];
  }
}

function goalSection(screen: Screen, ctx: ViewContext, r: Rect): void {
  const { model } = ctx;
  if (r.h < 2) return;
  const goal = currentGoal(model);
  const status = goal ? goal.status.replace("_", " ") : "";
  heading(screen, r, "goal", status, false);
  const rows = goalRows(model);
  if (rows.length === 0) {
    screen.put(r.x + 1, r.y + 1, truncate("No goal yet. A scan or a planner sets one.", r.w - 2), GRAY);
    return;
  }
  const sessions = new Map(model.sessions.map((s) => [s.id, s]));
  const rightW = Math.min(34, Math.floor(r.w * 0.38));
  rows.slice(0, r.h - 1).forEach((row, i) => {
    const node = row.item;
    const y = r.y + 1 + i;
    const glyph = nodeGlyph(node);
    const session = node.assignedSessionId ? sessions.get(node.assignedSessionId) : undefined;
    const showsStatus = node.kind !== "fact" && node.kind !== "hint" && node.kind !== "goal";
    const titleEnd = session ? r.x + r.w - rightW - 1 : showsStatus ? r.x + r.w - 15 : r.x + r.w;
    draw(screen, r.x + 1, y, [[row.prefix, GRAY], glyph, [` ${oneLine(node.title)}`, node.kind === "fact" || node.kind === "hint" ? GRAY : {}]], titleEnd);
    if (session) {
      draw(screen, r.x + r.w - rightW, y, [[pad(oneLine(session.title), rightW - 14), GRAY], [" "], [pad(sessionStatus(session), 13), TONES[sessionTone(session)]]], r.x + r.w);
    } else if (showsStatus) {
      draw(screen, r.x + r.w - 14, y, [[pad(node.status.replace("_", " "), 13), GRAY]], r.x + r.w);
    }
  });
}

function fleetSection(screen: Screen, ctx: ViewContext, r: Rect): void {
  const { model, now } = ctx;
  if (r.h < 2) return;
  heading(screen, r, "fleet · coverage · activity", "", false);
  let y = r.y + 1;
  const end = r.y + r.h;
  const sessions = engagementSessions(model);
  for (const m of model.machines) {
    if (y >= end) return;
    const online = m.status === "online";
    const parts: Segment[] = [
      [` ${online ? "●" : "○"} `, TONES[online ? "ok" : m.status === "offline" ? "bad" : "warn"]],
      [pad(oneLine(m.name), 14)],
      [" "],
      [pad(machineKind(m), 6), GRAY],
    ];
    if (m.status === "offline") {
      parts.push([`offline ${relativeTime(m.updatedAt, now)}`, TONES.bad]);
    } else {
      for (const runtime of machineRuntimes(m)) parts.push([`${runtime.name}  `, TONES[runtime.tone]]);
      const count = sessions.filter((s) => s.machineId === m.id && s.status !== "archived").length;
      parts.push([`${count} session${count === 1 ? "" : "s"}`, GRAY]);
    }
    draw(screen, r.x, y++, parts, r.x + r.w);
  }
  y++;
  const cov = coverage(model);
  const barW = Math.max(6, Math.min(24, r.w - 28));
  const rows: Segment[][] = [
    [[" assets  ", GRAY], ...bar(cov.tested, cov.assets, barW, "ok"), [`  ${cov.tested}/${cov.assets} tested`]],
    [[" checks  ", GRAY], ...bar(cov.checked, cov.checks, barW, "ok"), [`  ${cov.checked}/${cov.checks}`]],
  ];
  const { spent, budget } = spend(model);
  if (budget !== undefined) {
    const share = spent / budget;
    rows.push([[" budget  ", GRAY], ...bar(spent, budget, barW, share >= 1 ? "bad" : share >= 0.8 ? "warn" : "ok"), [`  ${Math.round(share * 100)}%`, TONES[share >= 0.8 ? "warn" : "text"]]]);
  }
  const chain = model.snapshot?.evidenceChain;
  rows.push([[" chain   ", GRAY], chain ? (chain.valid ? ["✓ stored evidence chain verified", TONES.ok] : ["✕ integrity alert", TONES.bad]) : ["· not checked yet", GRAY]]);
  for (const row of rows) {
    if (y >= end) return;
    draw(screen, r.x, y++, row, r.x + r.w);
  }
  y++;
  const textW = Math.max(10, r.w - 20);
  for (const event of model.activity) {
    if (y >= end) return;
    const lines = wrap(oneLine(event.summary), textW).slice(0, 2);
    const tone: Tone = event.type === "session.connection" || event.type === "session.error" ? "bad" : event.type === "approval.requested" ? "warn" : event.type.startsWith("finding.") ? "accent" : "text";
    draw(screen, r.x, y, [[` ${clock(Date.parse(event.createdAt))} `, GRAY], [pad(oneLine(event.actor), 10), GRAY], [" "], [lines[0] ?? "", TONES[tone]]], r.x + r.w);
    y++;
    if (lines[1] && y < end) draw(screen, r.x + 20, y++, [[lines[1], TONES[tone]]], r.x + r.w);
  }
}

function overview(screen: Screen, ctx: ViewContext, r: Rect): void {
  const items = attentionItems(ctx.model);
  if (r.w >= 110) {
    const leftW = Math.floor(r.w * 0.56);
    for (let y = r.y; y < r.y + r.h; y++) screen.put(r.x + leftW, y, "│", GRAY);
    const left = { x: r.x, y: r.y, w: leftW, h: r.h };
    const right = { x: r.x + leftW + 1, y: r.y, w: r.w - leftW - 1, h: r.h };
    const used = needsSection(screen, ctx, items, { ...left, h: Math.max(6, Math.floor(left.h * 0.62)) });
    goalSection(screen, ctx, { ...left, y: left.y + used + 1, h: left.h - used - 1 });
    const agentsH = Math.min(agentRows(ctx.model).length + 1, Math.max(4, Math.floor(right.h * 0.4)));
    agentList(screen, ctx, { ...right, h: Math.max(2, agentsH) });
    fleetSection(screen, ctx, { ...right, y: right.y + agentsH + 1, h: right.h - agentsH - 1 });
    return;
  }
  const used = needsSection(screen, ctx, items, { ...r, h: Math.max(6, Math.floor(r.h * 0.55)) });
  const agentsH = Math.min(agentRows(ctx.model).length + 1, Math.max(3, Math.floor((r.h - used) * 0.5)));
  agentList(screen, ctx, { ...r, y: r.y + used + 1, h: agentsH });
  goalSection(screen, ctx, { ...r, y: r.y + used + agentsH + 2, h: r.h - used - agentsH - 2 });
}

// ── Agents ─────────────────────────────────────────────────────────────────

/** How many panes fit, as columns and rows. */
export function paneGrid(w: number, h: number, zoom: boolean): { cols: number; rows: number } {
  if (zoom) return { cols: 1, rows: 1 };
  return { cols: w >= 120 ? 2 : 1, rows: h >= 24 ? 2 : 1 };
}

/** The session list's width in the agents window, or 0 when there's no room for it. */
export function sidebarWidth(cols: number, zoom: boolean): number {
  return cols >= 100 && !zoom ? Math.max(26, Math.min(34, Math.floor(cols * 0.2))) : 0;
}

/** How many sessions the agents window shows at once on a screen this big. */
export function paneCapacity(cols: number, rows: number, zoom: boolean): number {
  const sideW = sidebarWidth(cols, zoom);
  const grid = paneGrid(cols - (sideW ? sideW + 1 : 0), rows - 3, zoom);
  return grid.cols * grid.rows;
}

/** Where the agents window draws its panes, in the order of `ui.panes`. */
export function paneRects(cols: number, rows: number, ui: Pick<UiState, "zoom" | "panes">): Rect[] {
  const sideW = sidebarWidth(cols, ui.zoom);
  const area: Rect = { x: sideW ? sideW + 1 : 0, y: 1, w: cols - (sideW ? sideW + 1 : 0), h: rows - 3 };
  const grid = paneGrid(area.w, area.h, ui.zoom);
  const count = ui.zoom ? 1 : Math.max(1, Math.min(ui.panes.length, grid.cols * grid.rows));
  const usedCols = count <= 1 ? 1 : grid.cols;
  const usedRows = Math.max(1, Math.min(grid.rows, Math.ceil(count / usedCols)));
  const paneW = Math.floor((area.w - (usedCols - 1)) / usedCols);
  const paneH = Math.floor(area.h / usedRows);
  const rects: Rect[] = [];
  for (let row = 0; row < usedRows; row++) {
    for (let col = 0; col < usedCols; col++) {
      const x = area.x + col * (paneW + 1);
      const y = area.y + row * paneH;
      rects.push({
        x,
        y,
        w: col === usedCols - 1 ? area.x + area.w - x : paneW,
        h: row === usedRows - 1 ? area.y + area.h - y : paneH,
      });
    }
  }
  return rects;
}

/** The part of a pane that shows its transcript, without the time column. */
export function transcriptSize(pane: Rect): { w: number; h: number } {
  return { w: Math.max(1, pane.w - 2 - TIME_WIDTH), h: Math.max(1, pane.h - 1) };
}

function sidebar(screen: Screen, ctx: ViewContext, r: Rect, visiblePanes: number): void {
  const { model, ui } = ctx;
  const rows = agentRows(model);
  const archived = engagementSessions(model).filter((s) => s.status === "archived").length;
  const { start, shown: listH, note } = listWindow(rows.length, Math.max(3, r.h - 12), ui.agentIndex);
  heading(screen, r, "sessions", countNote(rows.length, archived ? `${archived} archived` : "", note), false);
  const focusedId = ui.panes[ui.pane];
  for (let i = 0; i < listH; i++) {
    const index = start + i;
    const row = rows[index];
    if (!row) continue;
    const s = row.item;
    const y = r.y + 1 + i;
    const isSelected = index === ui.agentIndex;
    if (isSelected) screen.fill(r.x, y, r.w, 1, " ", SELECTED);
    const inPane = ui.panes.indexOf(s.id);
    const marker = s.id === focusedId ? "▸" : inPane >= 0 && inPane < visiblePanes ? "·" : " ";
    draw(
      screen,
      r.x,
      y,
      [
        [padStart(String(index + 1), 2), isSelected ? SELECTED : GRAY],
        [marker, isSelected ? SELECTED : TONES.ok],
        [`${sessionGlyph(s)} `, isSelected ? SELECTED : TONES[sessionTone(s)]],
        [pad(`${row.prefix}${oneLine(s.title)}`, r.w - 13), isSelected ? SELECTED : {}],
        [padStart(money(s.costUsd || 0), 8), isSelected ? SELECTED : GRAY],
      ],
      r.x + r.w,
    );
  }
  let y = r.y + 2 + listH;
  const end = r.y + r.h;
  if (y < end) heading(screen, { ...r, y: y++ }, "machines", "", false);
  for (const m of model.machines) {
    if (y >= end) break;
    const online = m.status === "online";
    draw(screen, r.x, y++, [[` ${online ? "●" : "○"} `, TONES[online ? "ok" : m.status === "offline" ? "bad" : "warn"]], [`${oneLine(m.name)} `], [machineKind(m), GRAY]], r.x + r.w);
  }
  const focused = model.sessions.find((s) => s.id === focusedId);
  if (!focused || y + 2 >= end) return;
  y++;
  heading(screen, { ...r, y: y++ }, "focused", "", false);
  const intent = focused.intentNodeId ? model.snapshot?.exploration.find((n) => n.id === focused.intentNodeId) : undefined;
  const info = [
    `${focused.provider} · ${oneLine(focused.model ?? "default model")}`,
    `think ${focused.thinkingLevel ?? "default"} · ${money(focused.costUsd || 0)}`,
    ...(intent ? wrap(`intent: ${oneLine(intent.title)}`, r.w - 2) : []),
    ...(focused.summary ? wrap(oneLine(focused.summary), r.w - 2).slice(0, 3) : []),
  ];
  for (const line of info) {
    if (y >= end) break;
    screen.put(r.x + 1, y++, truncate(line, r.w - 2), GRAY);
  }
}

/** A pane's first line. The status always shows; the details, then the title, give way first. */
function paneHeader(screen: Screen, ctx: ViewContext, r: Rect, session: AgentSession, number: number, focused: boolean): void {
  const status = sessionStatus(session);
  const fixed = 1 + 2 + textWidth(status) + 1;
  const title = truncate(`${number} ${oneLine(session.title)}`, Math.max(1, r.w - fixed));
  const machine = oneLine(machineName(ctx.model, session.machineId));
  const metaRoom = r.w - fixed - textWidth(title) - 2;
  const meta = metaRoom >= 8 ? truncate(`${session.provider} ${session.role} @${machine} · ${money(session.costUsd || 0)}`, metaRoom) : "";
  const parts: Segment[] = [[` ${title}  `, BOLD], [meta ? `${meta}  ` : ""], [status, TONES[sessionTone(session)]]];
  if (focused) {
    screen.fill(r.x, r.y, r.w, 1, " ", SELECTED);
    draw(screen, r.x, r.y, parts.map(([text], i): Segment => [text, i === 0 ? { ...SELECTED, bold: true } : SELECTED]), r.x + r.w);
    return;
  }
  const end = draw(screen, r.x, r.y, parts, r.x + r.w);
  if (end < r.x + r.w) screen.put(end, r.y, ` ${"─".repeat(Math.max(0, r.x + r.w - end - 1))}`, GRAY);
}

function pane(screen: Screen, ctx: ViewContext, r: Rect, sessionId: string | undefined, focused: boolean): void {
  const { model, ui, now } = ctx;
  const session = sessionId ? model.sessions.find((s) => s.id === sessionId) : undefined;
  if (!session) {
    heading(screen, r, "empty pane", "", focused);
    const lines = wrap("Pick a session in the list with ↑↓ and press enter to show it here.", r.w - 4);
    lines.forEach((line, i) => screen.put(r.x + 2, r.y + 2 + i, line, GRAY));
    return;
  }
  paneHeader(screen, ctx, r, session, agentRows(model).findIndex((row) => row.item.id === session.id) + 1, focused);

  const body: Rect = { x: r.x, y: r.y + 1, w: r.w, h: r.h - 1 };
  const approval = sessionApproval(model, session.id);
  let approvalH = 0;
  if (approval && body.h >= 6) {
    // The agent waits on the approval, so it gets the room and the transcript keeps four lines.
    const detail = approvalBox(model, approval, now, body.w - 6, Math.min(9, Math.max(2, body.h - 2 - 4)));
    approvalH = detail.lines.length + 2;
    const boxRect = { x: body.x + 1, y: body.y + body.h - approvalH, w: body.w - 2, h: approvalH };
    box(screen, boxRect, TONES.warn, detail.title);
    detail.lines.slice(0, approvalH - 2).forEach((line, i) => draw(screen, boxRect.x + 2, boxRect.y + 1 + i, line, boxRect.x + boxRect.w - 1));
  }
  const textRect: Rect = { x: body.x + 1, y: body.y, w: body.w - 2, h: body.h - approvalH };
  const transcript = model.transcripts.get(session.id);
  const timeW = TIME_WIDTH;
  if (!transcript || (transcript.loading && transcript.messages.length === 0)) {
    screen.put(textRect.x, textRect.y, "loading…", GRAY);
  } else if (transcript.error && transcript.messages.length === 0) {
    wrap(`Could not load the transcript: ${oneLine(transcript.error)}`, textRect.w).forEach((line, i) => screen.put(textRect.x, textRect.y + i, line, TONES.bad));
  } else {
    const scroll = ui.scroll.get(session.id) ?? 0;
    const { lines } = transcriptTail(transcript.messages, model.live.get(session.id), textRect.w - timeW, textRect.h, scroll);
    if (lines.length === 0) screen.put(textRect.x, textRect.y, "No messages yet.", GRAY);
    lines.forEach((line, i) => {
      const y = textRect.y + i;
      screen.put(textRect.x, y, line.time, GRAY);
      screen.put(textRect.x + timeW, y, line.text, LINE_STYLES[line.tone]);
    });
    if (scroll > 0) {
      const note = ` ↓ ${scroll} lines below · end follows `;
      screen.put(textRect.x + Math.max(0, textRect.w - textWidth(note)), textRect.y + textRect.h - 1, note, { ...TONES.warn, inverse: true });
    }
  }

  const machine = model.machines.find((m) => m.id === session.machineId);
  const dropped = session.connectionWarning === "machine_offline" || (machine?.status === "offline" && session.status !== "stopped" && session.status !== "settled" && session.status !== "archived");
  if (dropped && textRect.h >= 5) {
    const since = machine?.status === "offline" ? relativeTime(machine.updatedAt, now) : "";
    const lines = wrap("The agent keeps running on the node, and nothing is lost. Riftor waits for it to reconnect before it escalates.", Math.min(56, textRect.w - 6));
    const w = Math.min(textRect.w - 2, Math.max(...lines.map(textWidth), 30) + 4);
    const h = lines.length + 3;
    const boxRect = { x: textRect.x + Math.floor((textRect.w - w) / 2), y: textRect.y + Math.floor((textRect.h - h) / 2), w, h };
    box(screen, boxRect, TONES.bad);
    screen.put(boxRect.x + 2, boxRect.y + 1, truncate(`${oneLine(machine?.name ?? session.machineId)} disconnected${since ? ` ${since} ago` : ""}`, w - 4), { ...TONES.bad, bold: true });
    lines.forEach((line, i) => screen.put(boxRect.x + 2, boxRect.y + 2 + i, line, GRAY));
  }
}

function agents(screen: Screen, ctx: ViewContext, r: Rect): void {
  const { ui } = ctx;
  const sideW = sidebarWidth(r.w, ui.zoom);
  const rects = paneRects(screen.width, screen.height, ui);
  if (sideW) {
    sidebar(screen, ctx, { ...r, w: sideW }, rects.length);
    for (let y = r.y; y < r.y + r.h; y++) screen.put(r.x + sideW, y, "│", GRAY);
  }
  const ids = ui.zoom ? [ui.panes[ui.pane]] : ui.panes;
  rects.forEach((rect, i) => {
    if (rect.x > r.x + (sideW ? sideW + 1 : 0)) {
      for (let y = rect.y; y < rect.y + rect.h; y++) screen.put(rect.x - 1, y, "│", GRAY);
    }
    pane(screen, ctx, rect, ids[i], ui.zoom || i === ui.pane);
  });
}

// ── Windows that only point to the web app so far, and overlays ─────────────

function placeholder(screen: Screen, ctx: ViewContext, r: Rect): void {
  const { model, ui } = ctx;
  const info = WINDOWS[ui.window];
  if (!info) return;
  const snap = model.snapshot;
  const lines: Segment[][] = [[[`${info.name} isn't in the terminal yet`, BOLD]], [["Until it is, open it in the web app:", GRAY]], [[webUrl(ctx.baseUrl, model.engagementId, info.webTab), TONES.info]], [[""]]];
  if (snap) {
    const counts = findingCounts(snap.findings);
    const cov = coverage(model);
    const summary: Record<string, string> = {
      findings: `${snap.findings.length} findings · ${counts.byReview.needs_review ?? 0} need review · ${counts.bySeverity.critical ?? 0} critical · ${counts.bySeverity.high ?? 0} high`,
      surface: `${cov.tested} of ${cov.assets} assets tested · ${cov.checked} of ${cov.checks} methodology checks`,
      fleet: `${model.machines.filter((m) => m.status === "online").length} of ${model.machines.length} machines online`,
      log: `${model.activity.length} recent events · the overview shows the newest`,
      report: `${snap.findings.filter((f) => f.reviewState !== "rejected").length} findings would go into a report · redacted by default`,
    };
    const text = summary[info.name];
    if (text) lines.push([[text]]);
  }
  const top = r.y + Math.max(1, Math.floor((r.h - lines.length) / 2) - 1);
  lines.forEach((line, i) => {
    const w = Math.min(width(line), r.w - 4);
    draw(screen, r.x + Math.max(2, Math.floor((r.w - w) / 2)), top + i, line, r.x + r.w - 2);
  });
}

const HELP: Array<[string, string]> = [
  ["0–6  [ ]", "switch window"],
  ["e", "switch engagement"],
  ["?", "this help"],
  ["q  ctrl+c", "quit"],
  ["", ""],
  ["↑↓  j k", "move in a list"],
  ["enter", "open what's selected"],
  ["tab", "overview: switch lists · agents: next pane"],
  ["a  h  d", "allow once · allow the host · deny"],
  ["", ""],
  ["s", "steer the agent, or send a prompt"],
  ["c", "cancel the running turn"],
  ["x", "stop the session and its commands"],
  ["R", "resume a stopped session"],
  ["z", "zoom the focused pane"],
  ["pgup pgdn end", "scroll the transcript · follow it"],
];

function overlay(screen: Screen, ctx: ViewContext): void {
  const { model, ui } = ctx;
  const o = ui.overlay;
  if (!o) return;
  let title: string;
  let lines: Segment[][];
  if (o.kind === "help") {
    title = "keys";
    lines = HELP.map(([key, label]) => (key ? [[pad(key, 16), TONES.info], [label]] : [[""]]));
    if (!model.canWrite) lines.push([[""]], [["Read-only: viewer tokens can't change anything.", TONES.warn]]);
  } else if (o.kind === "engagements") {
    title = "engagements";
    lines = model.engagements.map((e, i): Segment[] => {
      const style = i === o.index ? SELECTED : {};
      return [[` ${oneLine(e.name)} `, style], [`  ${oneLine(e.scope.target)}`, i === o.index ? SELECTED : GRAY]];
    });
    lines.push([[""]], [["enter open · esc close", GRAY]]);
  } else {
    const approval = model.approvals.find((a) => a.id === o.approvalId);
    title = "choose an answer";
    lines = (approval?.options ?? []).map((option, i): Segment[] => [[` ${i + 1}. ${oneLine(option)} `, i === o.index ? SELECTED : {}]]);
    lines.push([[""]], [["enter choose · esc close", GRAY]]);
  }
  const w = Math.min(screen.width - 4, Math.max(36, ...lines.map((l) => width(l) + 4)));
  const h = Math.min(screen.height - 4, lines.length + 2);
  const r = { x: Math.floor((screen.width - w) / 2), y: Math.floor((screen.height - h) / 2), w, h };
  // A blank column on each side sets the box apart from what is behind it.
  screen.fill(Math.max(0, r.x - 1), r.y, Math.min(screen.width, r.w + 2), r.h);
  box(screen, r, TONES.info, title);
  lines.slice(0, h - 2).forEach((line, i) => draw(screen, r.x + 2, r.y + 1 + i, line, r.x + w - 2));
}

/** Everything on screen, for one moment. */
export function render(ctx: ViewContext, cols: number, rows: number): Screen {
  const screen = new Screen(cols, rows);
  if (cols < MIN_WIDTH || rows < MIN_HEIGHT) {
    const message = sliceWidth(`Make the terminal at least ${MIN_WIDTH}×${MIN_HEIGHT}`, cols);
    screen.put(Math.max(0, Math.floor((cols - textWidth(message)) / 2)), Math.floor(rows / 2), message, TONES.warn);
    return screen;
  }
  statusLine(screen, ctx);
  const body: Rect = { x: 0, y: 1, w: cols, h: rows - 3 };
  const { model, ui } = ctx;
  if (!model.engagement) {
    const lines = [
      model.connection === "connecting" ? "Loading…" : "No engagement yet.",
      model.connection === "connecting" ? "" : "Create one in the web app, or with `riftor engagements create`.",
    ];
    lines.forEach((line, i) => screen.put(2, body.y + 1 + i, truncate(line, cols - 4), i === 0 ? BOLD : GRAY));
  } else if (!model.snapshot && ui.window !== 1) {
    screen.put(2, body.y + 1, truncate(`Loading ${oneLine(model.engagement.name)}…`, cols - 4), GRAY);
  } else if (ui.window === 0) {
    overview(screen, ctx, body);
  } else if (ui.window === 1) {
    agents(screen, ctx, body);
  } else {
    placeholder(screen, ctx, body);
  }
  keyLine(screen, ctx, rows - 2);
  windowBar(screen, ctx, rows - 1);
  overlay(screen, ctx);
  return screen;
}
