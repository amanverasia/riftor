import { isMeaninglessAssistantFiller, type SessionMessage } from "@riftor/contracts";
import type { LiveOutput } from "./model.ts";
import { clockTime } from "./select.ts";
import { clean, oneLine, truncate, wrap } from "./text.ts";

export type LineTone = "text" | "prompt" | "tool" | "result" | "fail" | "dim" | "thinking" | "live";

export interface TranscriptLine {
  /** `HH:MM` on the first line of a message, empty on the lines after it. */
  time: string;
  text: string;
  tone: LineTone;
}

/** A tool result is shown with this many lines. The web app shows all of it. */
const RESULT_LINES = 2;
/** Long agent replies are cut after this many lines. */
const TEXT_LINES = 80;
/** Only the start of huge outputs is read: what fits on a screen. */
const READ_CHARS = 16_000;

function str(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function quoted(value: string | undefined): string {
  return value ? `"${value}"` : "";
}

function words(...parts: Array<string | undefined | false>): string {
  return parts.filter(Boolean).join(" ");
}

/** What a tool call does, in one line: the command, the request, or its arguments. */
export function toolSummary(name: string, input: Record<string, unknown> | undefined, content = ""): string {
  const get = (key: string) => str(input?.[key]);
  let summary: string;
  switch (name) {
    case "bash":
      summary = get("command") ?? "";
      break;
    case "riftor_http":
      summary = words(get("method") ?? "GET", get("url"));
      break;
    case "riftor_probe":
      summary = words(
        get("vulnClass") && `vulnClass=${get("vulnClass")}`,
        get("param") && `param=${get("param")}`,
        input?.intrusive === true && "intrusive=true",
        get("url"),
      );
      break;
    case "riftor_recon":
      summary = words(get("task") && `task=${get("task")}`, get("target") && `target=${get("target")}`);
      break;
    case "riftor_finding":
      summary = words(get("action"), quoted(get("title")), get("severity"));
      break;
    case "riftor_delegate":
      summary = words(get("role") && `role=${get("role")}`, quoted(get("title") ?? get("task")));
      break;
    case "riftor_sessions":
      summary = words(get("action"), quoted(get("title") ?? get("sessionId")), quoted(get("message")));
      break;
    case "riftor_browser":
      summary = words(get("action"), get("url") ?? get("selector"));
      break;
    default:
      summary = Object.entries(input ?? {})
        .map(([key, value]) => {
          const text = str(value);
          if (text === undefined) return "";
          const short = truncate(oneLine(text), 40);
          return `${key}=${/\s/.test(short) ? `"${short}"` : short}`;
        })
        .filter(Boolean)
        .join(" ");
  }
  return oneLine(summary || content.slice(0, READ_CHARS));
}

function block(time: string, tone: LineTone, lead: string, text: string, width: number, maxLines: number): TranscriptLine[] {
  const indent = " ".repeat(lead.length);
  const wrapped = wrap(text, Math.max(1, width - lead.length));
  const shown = wrapped.slice(0, maxLines);
  const lines = shown.map((line, i) => ({ time: i === 0 ? time : "", text: (i === 0 ? lead : indent) + line, tone }));
  if (wrapped.length > maxLines) {
    const more = wrapped.length - maxLines;
    lines.push({ time: "", text: `${indent}… ${more} more line${more === 1 ? "" : "s"}`, tone: "dim" });
  }
  return lines;
}

/** The lines of a result: its first non-empty lines, and how many more there are. */
function resultLines(time: string, message: SessionMessage, width: number): TranscriptLine[] {
  const text = clean(message.content.slice(0, READ_CHARS)).trim();
  const tone: LineTone = message.isError ? "fail" : "result";
  if (!text) return [{ time, text: message.isError ? "‹ failed" : "‹ done", tone }];
  const all = text.split("\n").filter((line) => line.trim());
  const lead = "‹ ";
  const lines: TranscriptLine[] = all.slice(0, RESULT_LINES).map((line, i) => ({
    time: i === 0 ? time : "",
    text: (i === 0 ? lead : "  ") + truncate(line, Math.max(1, width - lead.length)),
    tone,
  }));
  const more = all.length - RESULT_LINES;
  if (more > 0) lines.push({ time: "", text: `  … ${more} more line${more === 1 ? "" : "s"}`, tone: "dim" });
  return lines;
}

const cache = new WeakMap<SessionMessage, { width: number; lines: TranscriptLine[] }>();

/** How one message reads in a pane `width` columns wide (not counting the time column). */
export function messageLines(message: SessionMessage, width: number): TranscriptLine[] {
  const hit = cache.get(message);
  if (hit?.width === width) return hit.lines;
  const time = clockTime(message.createdAt);
  let lines: TranscriptLine[];
  switch (message.kind) {
    case "tool_call":
      lines = block(time, "tool", "› ", `${message.toolName ?? "tool"} ${toolSummary(message.toolName ?? "", message.toolInput, message.content)}`, width, 3);
      break;
    case "tool_result":
      lines = resultLines(time, message, width);
      break;
    case "thinking":
      lines = [{ time, text: truncate(`thinking · ${oneLine(message.content.slice(0, 400))}`, width), tone: "thinking" }];
      break;
    case "notice":
      lines = block(time, "dim", "· ", clean(message.content.slice(0, READ_CHARS)).trim(), width, 3);
      break;
    case "error":
      lines = block(time, "fail", "! ", clean(message.content.slice(0, READ_CHARS)).trim(), width, 6);
      break;
    default: {
      const text = clean(message.content.slice(0, READ_CHARS)).trim();
      if (message.role === "assistant" && isMeaninglessAssistantFiller(text)) {
        lines = [];
      } else if (message.role === "user") {
        lines = block(time, "prompt", "» ", text, width, 12);
      } else if (message.role === "assistant") {
        lines = block(time, "text", "", text, width, TEXT_LINES);
      } else {
        lines = block(time, "dim", "· ", text, width, 6);
      }
    }
  }
  cache.set(message, { width, lines });
  return lines;
}

/** What the agent is writing right now, ending in a cursor. */
export function liveLines(live: LiveOutput | undefined, width: number): TranscriptLine[] {
  if (!live) return [];
  const text = clean(live.text.slice(-READ_CHARS)).trim();
  if (!text) return live.thinking ? [{ time: "", text: "thinking…", tone: "thinking" }] : [];
  const lines = wrap(`${text} ▌`, width).slice(-TEXT_LINES);
  return lines.map((line) => ({ time: "", text: line, tone: "live" as const }));
}

/**
 * The last `height` lines of a transcript, `scroll` lines up from its end. Works backwards
 * from the newest message, so a long transcript costs no more than a short one.
 */
export function transcriptTail(
  messages: readonly SessionMessage[],
  live: LiveOutput | undefined,
  width: number,
  height: number,
  scroll = 0,
): { lines: TranscriptLine[]; more: boolean } {
  const wanted = height + scroll;
  const collected: TranscriptLine[] = [...liveLines(live, width)];
  let i = messages.length - 1;
  while (i >= 0 && collected.length < wanted) {
    const message = messages[i];
    if (message) collected.unshift(...messageLines(message, width));
    i--;
  }
  const end = Math.max(0, collected.length - scroll);
  const start = Math.max(0, end - height);
  return { lines: collected.slice(start, end), more: start > 0 || i >= 0 };
}

/** How many lines a whole transcript takes, to know how far it can scroll. */
export function transcriptLineCount(messages: readonly SessionMessage[], live: LiveOutput | undefined, width: number): number {
  return messages.reduce((sum, message) => sum + messageLines(message, width).length, liveLines(live, width).length);
}
