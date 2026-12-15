import {
  isMeaninglessAssistantFiller,
  type SessionMessage,
} from "@riftor/contracts";

export { isMeaninglessAssistantFiller };

export type TranscriptFilter = "all" | "tools" | "errors" | "assistant";

export interface PairedToolCall {
  id: string;
  toolCallId?: string | undefined;
  toolName: string;
  toolInput?: Record<string, unknown> | undefined;
  callContent?: string;
  resultContent?: string;
  isError: boolean;
  status: "running" | "ok" | "error";
  createdAt: string;
  completedAt?: string;
}

export interface ToolRunGroup {
  kind: "tool_group";
  id: string;
  items: PairedToolCall[];
  toolNames: string[];
  errorCount: number;
  runningCount: number;
  startedAt: string;
  endedAt: string;
}

export type TranscriptEntry =
  | { kind: "message"; message: SessionMessage }
  | ToolRunGroup;

export interface TranscriptFilterOptions {
  query?: string;
  filter: TranscriptFilter;
}

function latestTimestamp(items: PairedToolCall[]): string {
  if (items.length === 0) return "";
  let best = items[0]!.completedAt ?? items[0]!.createdAt;
  let bestMs = Date.parse(best);
  for (const item of items) {
    const candidate = item.completedAt ?? item.createdAt;
    const ms = Date.parse(candidate);
    if (!Number.isNaN(ms) && (Number.isNaN(bestMs) || ms >= bestMs)) {
      best = candidate;
      bestMs = ms;
    }
  }
  return best;
}

function buildToolGroup(id: string, items: PairedToolCall[]): ToolRunGroup {
  const seen = new Set<string>();
  const toolNames: string[] = [];
  let errorCount = 0;
  let runningCount = 0;

  for (const item of items) {
    if (item.toolName && !seen.has(item.toolName)) {
      seen.add(item.toolName);
      toolNames.push(item.toolName);
    }
    if (item.status === "error" || item.isError) errorCount += 1;
    else if (item.status === "running") runningCount += 1;
  }

  return {
    kind: "tool_group",
    id,
    items,
    toolNames,
    errorCount,
    runningCount,
    startedAt: items[0]?.createdAt ?? "",
    endedAt: latestTimestamp(items),
  };
}

/**
 * Pair `tool_call` and `tool_result` messages by `toolCallId` and collapse
 * consecutive tool calls into `ToolRunGroup` entries while preserving user,
 * assistant, notice, and error messages in sequence.
 */
export function groupTranscriptMessages(messages: SessionMessage[]): TranscriptEntry[] {
  const flat: Array<{ kind: "message"; message: SessionMessage } | { kind: "tool"; item: PairedToolCall }> = [];
  const pendingByCallId = new Map<string, PairedToolCall>();

  for (const m of messages) {
    if (m.kind === "tool_call") {
      const item: PairedToolCall = {
        id: m.id,
        toolCallId: m.toolCallId,
        toolName: m.toolName || "tool",
        toolInput: m.toolInput,
        callContent: m.content,
        isError: Boolean(m.isError),
        status: m.isError ? "error" : "running",
        createdAt: m.createdAt,
      };
      if (m.toolCallId) {
        pendingByCallId.set(m.toolCallId, item);
      }
      flat.push({ kind: "tool", item });
      continue;
    }

    if (m.kind === "tool_result") {
      const existing = m.toolCallId ? pendingByCallId.get(m.toolCallId) : undefined;
      if (existing) {
        existing.resultContent = m.content;
        existing.isError = Boolean(m.isError);
        existing.status = m.isError ? "error" : "ok";
        existing.completedAt = m.createdAt;
        if ((!existing.toolName || existing.toolName === "tool") && m.toolName) {
          existing.toolName = m.toolName;
        }
        pendingByCallId.delete(m.toolCallId!);
      } else {
        flat.push({
          kind: "tool",
          item: {
            id: m.id,
            toolCallId: m.toolCallId,
            toolName: m.toolName || "tool",
            toolInput: m.toolInput,
            resultContent: m.content,
            isError: Boolean(m.isError),
            status: m.isError ? "error" : "ok",
            createdAt: m.createdAt,
            completedAt: m.createdAt,
          },
        });
      }
      continue;
    }

    if (m.role === "assistant" && m.kind === "text" && isMeaninglessAssistantFiller(m.content)) {
      continue;
    }

    flat.push({ kind: "message", message: m });
  }

  const out: TranscriptEntry[] = [];
  let toolBuffer: PairedToolCall[] = [];

  const flushBuffer = () => {
    if (toolBuffer.length === 0) return;
    const first = toolBuffer[0]!;
    out.push(buildToolGroup(`tgrp_${first.id}`, toolBuffer));
    toolBuffer = [];
  };

  for (const entry of flat) {
    if (entry.kind === "tool") {
      toolBuffer.push(entry.item);
    } else {
      flushBuffer();
      out.push(entry);
    }
  }
  flushBuffer();

  return out;
}

function toolItemMatchesQuery(item: PairedToolCall, needle: string): boolean {
  if (!needle) return true;
  if (item.toolName.toLowerCase().includes(needle)) return true;
  if (item.callContent && item.callContent.toLowerCase().includes(needle)) return true;
  if (item.resultContent && item.resultContent.toLowerCase().includes(needle)) return true;
  if (item.toolInput) {
    try {
      if (JSON.stringify(item.toolInput).toLowerCase().includes(needle)) return true;
    } catch {
      // ignore non-serializable toolInput
    }
  }
  return false;
}

function messageMatchesQuery(message: SessionMessage, needle: string): boolean {
  if (!needle) return true;
  if (message.content.toLowerCase().includes(needle)) return true;
  if (message.toolName && message.toolName.toLowerCase().includes(needle)) return true;
  if (message.toolInput) {
    try {
      if (JSON.stringify(message.toolInput).toLowerCase().includes(needle)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

/**
 * Filter grouped transcript entries by category chip and case-insensitive search query.
 */
export function filterTranscriptEntries(
  entries: TranscriptEntry[],
  { query = "", filter }: TranscriptFilterOptions,
): TranscriptEntry[] {
  const needle = query.trim().toLowerCase();
  const out: TranscriptEntry[] = [];

  for (const entry of entries) {
    if (entry.kind === "message") {
      const msg = entry.message;
      if (filter === "tools") continue;
      if (filter === "errors" && msg.kind !== "error" && !msg.isError) continue;
      if (filter === "assistant" && (msg.role !== "assistant" || msg.kind !== "text")) continue;
      if (!messageMatchesQuery(msg, needle)) continue;
      out.push(entry);
      continue;
    }

    // entry.kind === "tool_group"
    if (filter === "assistant") continue;

    let items = entry.items;
    if (filter === "errors") {
      items = items.filter((item) => item.status === "error" || item.isError);
    }
    if (needle) {
      items = items.filter((item) => toolItemMatchesQuery(item, needle));
    }
    if (items.length === 0) continue;

    if (items.length === entry.items.length) {
      out.push(entry);
    } else {
      out.push(buildToolGroup(entry.id, items));
    }
  }

  return out;
}

/**
 * Count logical transcript items (individual messages + individual paired tool calls)
 * for match-summary badges.
 */
export function countTranscriptItems(entries: TranscriptEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    count += entry.kind === "message" ? 1 : entry.items.length;
  }
  return count;
}

/** Whether two groupings of the same calls would render identically. */
export function sameToolGroup(a: ToolRunGroup, b: ToolRunGroup): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.items.length === b.items.length &&
      a.items.every((item, i) => {
        const other = b.items[i]!;
        return (
          item.id === other.id &&
          item.status === other.status &&
          item.toolName === other.toolName &&
          item.resultContent === other.resultContent &&
          item.completedAt === other.completedAt
        );
      }))
  );
}
