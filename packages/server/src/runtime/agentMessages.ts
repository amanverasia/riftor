import { type AvailableModel, omitUndefined } from "@riftor/contracts";

export function extractTextFromAgentMessage(msg: unknown): { text: string; thinking: string; role: string } {
  if (!msg || typeof msg !== "object") return { text: "", thinking: "", role: "assistant" };
  const rec = msg as Record<string, unknown>;
  const role = typeof rec.role === "string" ? rec.role : "assistant";
  const content = rec.content;
  if (typeof content === "string") return { text: content, thinking: "", role };
  if (!Array.isArray(content)) return { text: "", thinking: "", role };

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") textParts.push(b.text);
    if (b.type === "thinking" && typeof b.thinking === "string") thinkingParts.push(b.thinking);
  }
  return { text: textParts.join("\n"), thinking: thinkingParts.join("\n"), role };
}

/** How much of a tool's output the transcript keeps. */
export const MAX_TOOL_OUTPUT_CHARS = 12_000;

export function extractToolOutputText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return JSON.stringify(result ?? "");
  const rec = result as Record<string, unknown>;
  if (Array.isArray(rec.content)) {
    return rec.content
      .map((item) => {
        if (!item || typeof item !== "object") return JSON.stringify(item);
        if ("text" in item) return String(item.text);
        return "type" in item && item.type === "image" ? "[Image]" : JSON.stringify(item);
      })
      .join("\n");
  }
  return JSON.stringify(result);
}

/** Flattens ACP content blocks (text, or nested content) into plain text. */
export function extractAcpContentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractAcpContentText).filter(Boolean).join("\n");
  }
  if (typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (rec.content !== undefined) return extractAcpContentText(rec.content);
  }
  return "";
}

export function normalizeAvailableModels(raw: Array<Record<string, unknown>>): AvailableModel[] {
  const out: AvailableModel[] = [];
  for (const m of raw) {
    const provider = typeof m.provider === "string" ? m.provider : "";
    const id = typeof m.id === "string" ? m.id : "";
    if (!provider || !id) continue;
    out.push(omitUndefined<AvailableModel>({
      provider,
      id,
      name: typeof m.name === "string" ? m.name : undefined,
      reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
    }));
  }
  return out;
}
