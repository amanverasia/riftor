import {
  assessPrivateHost,
  evaluateScopeHost,
  normalizeHost,
  type HostAddressResolver,
  type Scope,
} from "@riftor/contracts";
import type { RiftorApiClient } from "./apiClient.ts";
import { boolSchema, enumSchema, numSchema, objSchema, strSchema, type JsonSchema } from "./schema.ts";

export interface BrowserToolDeps {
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
  client: Pick<RiftorApiClient, "isConnected" | "browserAction">;
  nonce: string;
  refreshSnapshot: () => Promise<unknown>;
  getScope?: () => Scope | null;
  /** Injected DNS resolver for rebinding checks; defaults to system DNS in the factory. */
  resolveHostAddresses?: HostAddressResolver;
  hostResolveTimeoutMs?: number;
  assertScopeForHost: (host: string, opts?: { allowScopeUnknown?: boolean }) => void;
  isScopeUnknown?: () => boolean;
  requireScopeKnownOrConfirmed?: (ctx: any, toolName: string, hosts: string[]) => Promise<boolean>;
  wrapUntrusted: (text: string, nonce: string, source: string) => string;
  truncateText: (text: string, maxChars?: number) => string;
}

async function assertBrowserNavigationUrl(
  rawUrl: string,
  scope: Scope | null | undefined,
  assertScopeForHost: (host: string) => void,
  ctx?: any,
  resolver?: HostAddressResolver,
  timeoutMs?: number,
): Promise<string> {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("url is required for action=navigate");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`BLOCKED: Disallowed URL scheme "${parsed.protocol}" (only http/https allowed).`);
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) {
    throw new Error(`BLOCKED: Could not parse hostname from "${trimmed}".`);
  }

  assertScopeForHost(host);

  if (scope) {
    const verdict = evaluateScopeHost(host, scope);
    if (verdict.verdict === "out_of_scope") {
      throw new Error(`BLOCKED: ${verdict.message}`);
    }
    if (scope.mode === "strict" && verdict.verdict !== "in_scope") {
      throw new Error(`BLOCKED (strict scope): ${verdict.message}`);
    }
    // Shared literal + resolved-address check: an in-scope hostname that
    // resolves to a private/metadata address is refused unless that address
    // is itself explicitly listed in-scope by IP/CIDR. The control-plane
    // browser guard enforces the same rule for Documents and subresources,
    // so browser navigations hard-block here instead of prompting.
    const assessment = await assessPrivateHost(host, scope, resolver, { timeoutMs });
    if (assessment.requiresOperatorConfirmation) {
      throw new Error(
        `BLOCKED: ${assessment.reason}. Add the host/IP/CIDR to engagement in-scope to allow browser access.`,
      );
    }
  } else {
    // Standalone (no engagement scope): prompt when an operator UI exists,
    // otherwise warn and allow rather than crash local workflows.
    const assessment = await assessPrivateHost(host, null, resolver, { timeoutMs });
    if (assessment.requiresOperatorConfirmation) {
      if (ctx?.hasUI && typeof ctx.ui?.confirm === "function") {
        const ok = await ctx.ui.confirm(
          "Private/Restricted Browser Target",
          `riftor_browser would navigate to "${host}".\n${assessment.reason}\n\nAllow anyway?`,
        );
        if (!ok) throw new Error(`BLOCKED: ${assessment.reason}`);
      } else if (typeof ctx?.ui?.notify === "function") {
        ctx.ui.notify(`Warning: riftor_browser navigating to restricted host "${host}" (${assessment.reason})`, "warning");
      }
    }
  }

  return trimmed;
}

export function registerBrowserTool(deps: BrowserToolDeps): void {
  const { pi, client, nonce, refreshSnapshot, getScope, resolveHostAddresses, hostResolveTimeoutMs, assertScopeForHost, isScopeUnknown, requireScopeKnownOrConfirmed, wrapUntrusted, truncateText } = deps;

  pi.registerTool({
    name: "riftor_browser",
    label: "Browser",
    description:
      "Scope-checked headless Chromium browser for interactive web app inspection, live operator mirroring, reusing saved engagement auth profiles, and capturing SHA-256 chained screenshot evidence.",
    promptGuidelines: [
      "Use riftor_browser when testing SPAs, client-side flows, or authenticated web apps using saved engagement auth profiles (`profiles` / `use_profile`).",
      "Every navigation and subresource request is strictly checked against engagement scope (no loopback exemption). Capture reproducible proof with `screenshot`.",
    ],
    parameters: objSchema({
      action: enumSchema([
        "status",
        "navigate",
        "snapshot",
        "click",
        "type",
        "screenshot",
        "profiles",
        "use_profile",
        "save_profile",
        "close",
      ]),
      url: strSchema("Target HTTP/HTTPS URL for action=navigate", true),
      selector: strSchema("CSS selector for click or type", true),
      x: numSchema("Viewport X coordinate for click", true),
      y: numSchema("Viewport Y coordinate for click", true),
      text: strSchema("Text to enter for action=type", true),
      clear: boolSchema("Clear existing field value before typing", true),
      submit: boolSchema("Press Enter after typing", true),
      profileName: strSchema("Saved auth profile name for use_profile / save_profile", true),
      title: strSchema("Evidence title for action=screenshot", true),
      findingId: strSchema("Optional finding ID to link screenshot evidence", true),
      format: enumSchema(["jpeg", "png"], "Screenshot image format (default jpeg)", true),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!client.isConnected) {
        throw new Error("riftor_browser requires an active Riftor Control Plane connection.");
      }

      const payload: Record<string, unknown> = { action: params.action };
      if (params.action === "navigate") {
        await refreshSnapshot();
        const scope = getScope ? getScope() : null;
        let allowScopeUnknown = false;
        let hostForPrompt: string | undefined;
        try {
          const parsed = new URL(String(params.url ?? ""));
          if (parsed.protocol === "http:" || parsed.protocol === "https:") hostForPrompt = parsed.hostname;
        } catch {
          hostForPrompt = undefined;
        }
        if (hostForPrompt) {
          if (requireScopeKnownOrConfirmed) {
            allowScopeUnknown = await requireScopeKnownOrConfirmed(ctx, "riftor_browser", [hostForPrompt]);
          } else {
            const unknown = isScopeUnknown ? isScopeUnknown() : getScope ? !scope : false;
            if (unknown) {
              throw new Error(
                `BLOCKED riftor_browser: scope_unavailable — engagement scope could not be fetched from the control plane; refusing to contact target(s) ${hostForPrompt} until scope is known or an operator confirms.`,
              );
            }
          }
        }
        payload.url = await assertBrowserNavigationUrl(
          String(params.url ?? ""),
          scope,
          (host) => assertScopeForHost(host, { allowScopeUnknown }),
          ctx,
          resolveHostAddresses,
          hostResolveTimeoutMs,
        );
      } else {
        if (params.url !== undefined) payload.url = params.url;
      }

      if (params.selector !== undefined) payload.selector = params.selector;
      if (params.x !== undefined) payload.x = params.x;
      if (params.y !== undefined) payload.y = params.y;
      if (params.text !== undefined) payload.text = params.text;
      if (params.clear !== undefined) payload.clear = params.clear;
      if (params.submit !== undefined) payload.submit = params.submit;
      if (params.profileName !== undefined) payload.profileName = params.profileName;
      if (params.title !== undefined) payload.title = params.title;
      if (params.findingId !== undefined) payload.findingId = params.findingId;
      if (params.format !== undefined) payload.format = params.format;

      const res = await client.browserAction(payload);

      if (res.runtimeRequired === true) {
        const approval = (res.approval ?? {}) as Record<string, unknown>;
        return {
          content: [
            {
              type: "text",
              text:
                `Browser runtime is not installed yet on this host. ` +
                `Approval gate ${String(approval.id ?? "")} (${String(approval.title ?? "browser_install")}) is waiting for an operator in Mission Control. ` +
                `${String(res.message ?? "")}`.trim(),
            },
          ],
          details: res,
        };
      }

      if (
        params.action === "navigate" ||
        params.action === "snapshot" ||
        params.action === "click" ||
        params.action === "type"
      ) {
        const snapshotData = res.snapshot ?? res;
        return {
          content: [
            {
              type: "text",
              text: wrapUntrusted(
                truncateText(JSON.stringify(snapshotData, null, 2)),
                nonce,
                "riftor_browser",
              ),
            },
          ],
          details: { action: params.action, context: res.context },
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        details: res,
      };
    },
  });
}
