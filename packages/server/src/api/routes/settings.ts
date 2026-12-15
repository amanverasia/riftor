import { type EngagementWebhookOverride, loadSecrets, saveSecrets } from "../../config.ts";
import { DEFAULT_WEBHOOK_EVENTS, VALID_WEBHOOK_EVENTS } from "../../network/webhookNotifier.ts";
import { buildTelemetryPreview } from "../../telemetry/sender.ts";
import { resolveTelemetryStatus, updateTelemetrySettings } from "../../telemetry/settings.ts";
import { errJson, json, readJsonBody } from "../http.ts";
import type { RouteContext } from "./context.ts";

/** Usage data, secrets and the notification test. */
export async function settingsRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, path, method, principal, config, stores, burp, webhookNotifier } = ctx;

  if (path === "/api/settings/telemetry" && method === "GET") {
    return json({ status: resolveTelemetryStatus({ dataDir: config.dataDir }).status });
  }
  if (path === "/api/settings/telemetry" && method === "PUT") {
    // Install-wide setting: engagement-scoped admin tokens may not change it.
    if (principal?.engagementId) {
      return errJson("Forbidden: install-wide setting requires an unscoped admin token", 403);
    }
    const body = await readJsonBody<{ enabled?: unknown; acknowledgeNotice?: unknown }>(req);
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return errJson("enabled must be a boolean", 400);
    }
    updateTelemetrySettings(config.dataDir, {
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      acknowledgeNotice: body.acknowledgeNotice === true,
    });
    return json({ status: resolveTelemetryStatus({ dataDir: config.dataDir }).status });
  }
  if (path === "/api/settings/telemetry/preview" && method === "GET") {
    return json(buildTelemetryPreview({ dataDir: config.dataDir, stores }));
  }

  if (path === "/api/secrets" && method === "GET") {
    const s = loadSecrets(config.dataDir);
    const defaultEvents = s.webhookEvents ?? [...DEFAULT_WEBHOOK_EVENTS];
    const engagementWebhooksMeta: Record<string, { configured: boolean; events: string[]; cooldownSec?: number }> = {};
    for (const [engId, entry] of Object.entries(s.engagementWebhooks ?? {})) {
      engagementWebhooksMeta[engId] = {
        configured: Boolean(entry.url?.trim()),
        events: entry.events !== undefined ? entry.events : [...defaultEvents],
        ...(entry.cooldownSec !== undefined ? { cooldownSec: entry.cooldownSec } : {}),
      };
    }
    return json({
      caidoUrl: s.caidoUrl,
      caidoTokenConfigured: Boolean(s.caidoToken),
      burpMcpUrl: s.burpMcpUrl,
      burpMcpTokenConfigured: Boolean(s.burpMcpToken),
      shodanConfigured: Boolean(s.shodanApiKey),
      githubConfigured: Boolean(s.githubToken),
      webhookConfigured: Boolean(s.webhookUrl),
      webhookEvents: defaultEvents,
      webhookCooldownSec: s.webhookCooldownSec ?? 0,
      engagementWebhooksMeta,
    });
  }
  if (path === "/api/secrets" && method === "PUT") {
    const body = await readJsonBody<{
      caidoUrl?: string;
      caidoToken?: string;
      burpMcpUrl?: string;
      burpMcpToken?: string;
      shodanApiKey?: string;
      githubToken?: string;
      webhookUrl?: string;
      webhookEvents?: string[];
      webhookCooldownSec?: number;
      engagementWebhook?: {
        engagementId: string;
        url?: string;
        events?: string[] | null;
        cooldownSec?: number | null;
        clear?: boolean;
      };
    }>(req);
    const webhookEvents = Array.isArray(body.webhookEvents)
      ? body.webhookEvents.filter((e): e is string => typeof e === "string" && VALID_WEBHOOK_EVENTS.has(e))
      : undefined;
    const webhookCooldownSec =
      typeof body.webhookCooldownSec === "number" && Number.isFinite(body.webhookCooldownSec)
        ? Math.max(0, body.webhookCooldownSec)
        : undefined;
    let engagementWebhooksUpdate: Record<string, EngagementWebhookOverride> | undefined;
    if (body.engagementWebhook && typeof body.engagementWebhook === "object") {
      const engId =
        typeof body.engagementWebhook.engagementId === "string"
          ? body.engagementWebhook.engagementId.trim()
          : "";
      if (!engId) {
        return errJson("engagementWebhook.engagementId is required", 400);
      }
      const current = loadSecrets(config.dataDir);
      const nextMap: Record<string, EngagementWebhookOverride> = { ...(current.engagementWebhooks ?? {}) };
      if (body.engagementWebhook.clear === true) {
        delete nextMap[engId];
      } else {
        const nextEntry: EngagementWebhookOverride = { ...(nextMap[engId] ?? {}) };
        if (body.engagementWebhook.url !== undefined) {
          const trimmedUrl = typeof body.engagementWebhook.url === "string" ? body.engagementWebhook.url.trim() : "";
          if (trimmedUrl) {
            nextEntry.url = trimmedUrl;
          } else {
            delete nextEntry.url;
          }
        }
        if (body.engagementWebhook.events === null) {
          delete nextEntry.events;
        } else if (Array.isArray(body.engagementWebhook.events)) {
          nextEntry.events = body.engagementWebhook.events.filter(
            (e): e is string => typeof e === "string" && VALID_WEBHOOK_EVENTS.has(e),
          );
        }
        if (body.engagementWebhook.cooldownSec === null) {
          delete nextEntry.cooldownSec;
        } else if (
          typeof body.engagementWebhook.cooldownSec === "number" &&
          Number.isFinite(body.engagementWebhook.cooldownSec)
        ) {
          nextEntry.cooldownSec = Math.max(0, body.engagementWebhook.cooldownSec);
        }
        if (
          nextEntry.url !== undefined ||
          nextEntry.events !== undefined ||
          nextEntry.cooldownSec !== undefined
        ) {
          nextMap[engId] = nextEntry;
        } else {
          delete nextMap[engId];
        }
      }
      engagementWebhooksUpdate = nextMap;
    }
    saveSecrets(config.dataDir, {
      caidoUrl: body.caidoUrl,
      caidoToken: body.caidoToken,
      burpMcpUrl: body.burpMcpUrl,
      burpMcpToken: body.burpMcpToken,
      shodanApiKey: body.shodanApiKey,
      githubToken: body.githubToken,
      webhookUrl: body.webhookUrl,
      ...(webhookEvents !== undefined ? { webhookEvents } : {}),
      ...(webhookCooldownSec !== undefined ? { webhookCooldownSec } : {}),
      ...(engagementWebhooksUpdate !== undefined ? { engagementWebhooks: engagementWebhooksUpdate } : {}),
    });
    if (body.burpMcpUrl !== undefined || body.burpMcpToken !== undefined) {
      const nextSecrets = loadSecrets(config.dataDir);
      burp?.setConfig({
        url: nextSecrets.burpMcpUrl || "",
        token: nextSecrets.burpMcpToken,
      });
    }
    return json({ ok: true });
  }
  if (path === "/api/notifications/test" && method === "POST") {
    if (!webhookNotifier) return errJson("Webhook notifier unavailable", 500);
    const body = await readJsonBody<{ engagementId?: string }>(req);
    const engagementId =
      typeof body.engagementId === "string" && body.engagementId.trim()
        ? body.engagementId.trim()
        : undefined;
    const res = await webhookNotifier.sendTest(engagementId);
    return json(res, res.ok ? 200 : 400);
  }

  return null;
}
