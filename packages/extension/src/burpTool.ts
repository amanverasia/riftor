import { readFile } from "node:fs/promises";
import { isInfraHost, isIp, normalizeHost } from "@riftor/contracts";
import type { RiftorApiClient } from "./apiClient.ts";
import { enumSchema, objSchema, strSchema, type JsonSchema } from "./schema.ts";

export interface BurpToolDeps {
  pi: {
    registerTool(def: {
      name: string;
      label: string;
      description: string;
      promptGuidelines?: string[];
      parameters: JsonSchema;
      execute: (
        toolCallId: string,
        params: any,
        signal: AbortSignal | undefined,
        onUpdate: ((update: { content: Array<{ type: "text"; text: string }> }) => void) | undefined,
        ctx: any,
      ) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
    }): void;
  };
  client: Pick<RiftorApiClient, "isConnected" | "burpStatus" | "burpTools" | "burpCall">;
  nonce: string;
  refreshSnapshot: () => Promise<unknown>;
  assertScopeForHost: (host: string, opts?: { allowScopeUnknown?: boolean }) => void;
  isScopeUnknown?: () => boolean;
  requireScopeKnownOrConfirmed?: (ctx: any, toolName: string, hosts: string[]) => Promise<boolean>;
  wrapUntrusted: (text: string, nonce: string, source: string) => string;
  truncateText: (text: string, maxChars?: number) => string;
}

function extractHostForScope(target: string): string {
  const trimmed = target.trim();
  if (!trimmed) return "";
  if (trimmed.includes("://")) {
    try {
      return normalizeHost(new URL(trimmed).hostname);
    } catch {
      return normalizeHost(trimmed);
    }
  }
  if (trimmed.includes("::") && !trimmed.startsWith("[")) {
    return normalizeHost(`[${trimmed}]`);
  }
  return normalizeHost(trimmed);
}

/**
 * Extract all normalized target hostnames/IPs referenced anywhere in a JSON
 * argument tree for local scope pre-checks before a Burp MCP call.
 */
export function extractBurpTargets(value: unknown, depth = 0, seen = new WeakSet<object>()): string[] {
  const out: string[] = [];
  if (depth > 8 || value == null) return out;

  const pushHost = (candidate: string) => {
    const host = extractHostForScope(candidate);
    if (host) out.push(host);
  };

  if (typeof value === "string") {
    for (const match of value.matchAll(/\bhttps?:\/\/(?:(?!https?:\/\/)[^\s"'<>])+/gi)) {
      const cleaned = match[0].replace(/[,;)\]]+$/, "");
      if (cleaned) pushHost(cleaned);
    }
    for (const match of value.matchAll(/\bhost:\s*([^\s\r\n,;"'<>]+)/gi)) {
      if (match[1]) pushHost(match[1]);
    }
    for (const match of value.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
      if (isIp(match[0])) pushHost(match[0]);
    }
    const trimmed = value.trim();
    if (
      /^(?:[a-z0-9.-]+\.[a-z]{2,}|localhost)(?::\d+)?$/i.test(trimmed) ||
      /^\[?::1\]?(?::\d+)?$/.test(trimmed)
    ) {
      pushHost(trimmed);
    }
    return [...new Set(out)];
  }

  if (typeof value !== "object") return out;
  if (seen.has(value)) return out;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      out.push(...extractBurpTargets(item, depth + 1, seen));
    }
  } else {
    for (const item of Object.values(value as Record<string, unknown>)) {
      out.push(...extractBurpTargets(item, depth + 1, seen));
    }
  }

  return [...new Set(out)];
}

export function registerBurpTool(deps: BurpToolDeps): void {
  const { pi, client, nonce, refreshSnapshot, assertScopeForHost, isScopeUnknown, requireScopeKnownOrConfirmed, wrapUntrusted, truncateText } = deps;

  pi.registerTool({
    name: "riftor_burp",
    label: "Burp MCP",
    description:
      "Bridge to the operator's Burp Suite MCP server: inspect proxy history and scanner issues, send requests through Burp, and create Repeater tabs. Works against a local Burp or one running on a remote worker reached through a tunnel.",
    promptGuidelines: [
      "Use riftor_burp when the operator has Burp open: its proxy history is authenticated traffic and its scanner issues are already triaged by Burp.",
      "Every call is scope-checked against the engagement; a destination in the tool arguments must be in scope.",
    ],
    parameters: objSchema({
      action: enumSchema(
        ["status", "tools", "call"],
        "status = connectivity, tools = list Burp tools, call = invoke one",
      ),
      toolName: strSchema("Burp tool name for action=call", true),
      argsJson: strSchema("JSON object of tool arguments, or @/path/to/args.json", true),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!client.isConnected) {
        throw new Error("riftor_burp requires an active Riftor Control Plane connection.");
      }

      if (params.action === "status") {
        const status = await client.burpStatus();
        return {
          content: [
            {
              type: "text",
              text: status.configured
                ? JSON.stringify(status, null, 2)
                : "Burp MCP is not configured. Set BURP_MCP_URL (e.g. http://127.0.0.1:9876) in the control plane environment or secrets.json.",
            },
          ],
          details: status,
        };
      }

      if (params.action === "tools") {
        const { tools } = await client.burpTools();
        const text =
          tools.length === 0
            ? "Burp MCP returned no tools."
            : tools.map((t) => `- ${t.name}${t.description ? ` — ${t.description}` : ""}`).join("\n");
        return { content: [{ type: "text", text }], details: { count: tools.length } };
      }

      if (params.action === "call") {
        if (!params.toolName) throw new Error("toolName is required for action=call");
        let args: Record<string, unknown> = {};
        if (typeof params.argsJson === "string" && params.argsJson.trim()) {
          const raw = params.argsJson.trim();
          const jsonText = raw.startsWith("@") ? await readFile(raw.slice(1), "utf8") : raw;
          const parsed = JSON.parse(jsonText) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("argsJson must be a JSON object");
          }
          args = parsed as Record<string, unknown>;
        }

        await refreshSnapshot();
        const hosts = extractBurpTargets(args).filter((host) => !isInfraHost(host));
        // A Burp call can contact a target in ways the host extractor may not
        // see, so while scope is unknown every call requires confirmation
        // (the helper/fallback below is a no-op when scope is known).
        let allowScopeUnknown = false;
        if (requireScopeKnownOrConfirmed) {
          allowScopeUnknown = await requireScopeKnownOrConfirmed(ctx, "riftor_burp", hosts);
        } else if (isScopeUnknown?.()) {
          const target = hosts.length > 0 ? hosts.join(", ") : "the configured target";
          throw new Error(
            `BLOCKED riftor_burp: scope_unavailable — engagement scope could not be fetched from the control plane; refusing to contact target(s) ${target} until scope is known or an operator confirms.`,
          );
        }
        for (const host of hosts) {
          assertScopeForHost(host, { allowScopeUnknown });
        }

        const res = await client.burpCall(params.toolName, args);
        return {
          content: [
            {
              type: "text",
              text: wrapUntrusted(
                truncateText(JSON.stringify(res.result ?? null, null, 2)),
                nonce,
                `burp:${params.toolName}`,
              ),
            },
          ],
          details: { tool: params.toolName },
        };
      }

      throw new Error(`Unknown action: ${params.action}`);
    },
  });
}
