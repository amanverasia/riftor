import type { ApprovalKind } from "@riftor/contracts";

export interface AcpOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface AcpPermission {
  options: AcpOption[];
  title: string;
  message: string;
  kind: ApprovalKind;
}

/** What an ACP agent asks permission for, or null if it offers no way to answer. */
export function readAcpPermission(params: Record<string, unknown>): AcpPermission | null {
  const toolCall =
    params.toolCall && typeof params.toolCall === "object"
      ? (params.toolCall as Record<string, unknown>)
      : {};
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options = rawOptions
    .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === "object")
    .map((o) => ({
      optionId: typeof o.optionId === "string" ? o.optionId : "",
      name: typeof o.name === "string" ? o.name : "",
      kind: typeof o.kind === "string" ? o.kind : "",
    }))
    .filter((o) => o.optionId);
  if (options.length === 0) return null;

  const title =
    typeof toolCall.title === "string" && toolCall.title.trim()
      ? toolCall.title.trim()
      : "ACP agent permission";
  const rawInput =
    toolCall.rawInput && typeof toolCall.rawInput === "object" ? JSON.stringify(toolCall.rawInput) : "";
  const message = [
    title,
    typeof toolCall.kind === "string" ? `Tool kind: ${toolCall.kind}` : "",
    rawInput ? `Input: ${rawInput.slice(0, 2000)}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  let kind: ApprovalKind = "agent_confirm";
  const lower = title.toLowerCase();
  if (lower.includes("scope") || lower.includes("unlisted")) kind = "out_of_scope";
  else if (toolCall.kind === "execute" || lower.includes("command") || lower.includes("shell")) {
    kind = "dangerous_command";
  }

  return { options, title, message, kind };
}

/**
 * Maps an approval decision onto one of the ACP permission options.
 * Returns undefined when no option matches (caller replies "cancelled").
 */
export function chooseAcpOption(
  options: AcpOption[],
  approved: boolean,
): string | undefined {
  const preferredKinds = approved
    ? ["allow_once", "allow_always"]
    : ["reject_once", "reject_always"];
  for (const kind of preferredKinds) {
    const match = options.find((o) => o.kind === kind);
    if (match) return match.optionId;
  }
  const fallback = approved ? /allow|approv|accept/i : /reject|deny|declin/i;
  return options.find((o) => fallback.test(o.kind) || fallback.test(o.name))?.optionId;
}
