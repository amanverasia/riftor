import { type EngagementWebhookOverride, loadSecrets, saveSecrets } from "../../config.ts";
import { DEFAULT_WEBHOOK_EVENTS, VALID_WEBHOOK_EVENTS } from "../../network/webhookNotifier.ts";
import { buildTelemetryPreview } from "../../telemetry/sender.ts";
import { resolveTelemetryStatus, updateTelemetrySettings } from "../../telemetry/settings.ts";
import { errJson, json } from "../http.ts";
import { fields, flag, list, number, orNull, readBody, requiredText, text } from "../requestBody.ts";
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
    const body = await readBody(req, { enabled: flag, acknowledgeNotice: flag });
    updateTelemetrySettings(config.dataDir, body);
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
    const { engagementWebhook, ...body } = await readBody(req, {
      caidoUrl: text,
      caidoToken: text,
      burpMcpUrl: text,
      burpMcpToken: text,
      shodanApiKey: text,
      githubToken: text,
      webhookUrl: text,
      webhookEvents: list(text),
      webhookCooldownSec: number,
      engagementWebhook: fields({
        engagementId: requiredText,
        url: text,
        events: orNull(list(text)),
        cooldownSec: orNull(number),
        clear: flag,
      }),
    });
    const knownEvents = (events: string[]) => events.filter((event) => VALID_WEBHOOK_EVENTS.has(event));
    let engagementWebhooks: Record<string, EngagementWebhookOverride> | undefined;
    if (engagementWebhook) {
      const { url, events, cooldownSec, clear } = engagementWebhook;
      const engId = engagementWebhook.engagementId.trim();
      engagementWebhooks = { ...loadSecrets(config.dataDir).engagementWebhooks };
      const next: EngagementWebhookOverride = clear ? {} : { ...engagementWebhooks[engId] };
      if (!clear) {
        if (url?.trim()) next.url = url.trim();
        else if (url !== undefined) delete next.url;
        if (events) next.events = knownEvents(events);
        else if (events === null) delete next.events;
        if (typeof cooldownSec === "number") next.cooldownSec = Math.max(0, cooldownSec);
        else if (cooldownSec === null) delete next.cooldownSec;
      }
      if (Object.keys(next).length > 0) engagementWebhooks[engId] = next;
      else delete engagementWebhooks[engId];
    }
    saveSecrets(config.dataDir, {
      ...body,
      webhookEvents: body.webhookEvents && knownEvents(body.webhookEvents),
      webhookCooldownSec: body.webhookCooldownSec === undefined ? undefined : Math.max(0, body.webhookCooldownSec),
      engagementWebhooks,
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
    const body = await readBody(req, { engagementId: text });
    const res = await webhookNotifier.sendTest(body.engagementId?.trim() || undefined);
    return json(res, res.ok ? 200 : 400);
  }

  return null;
}
