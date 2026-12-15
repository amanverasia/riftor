import type { MachineStatus, ServerWsEvent } from "@riftor/contracts";
import type { EngagementWebhookOverride } from "../config.ts";
import type { RiftorStores } from "../db/stores.ts";

export type WebhookEventType =
  | "approval.created"
  | "finding.critical_high"
  | "machine.offline"
  | "budget.exceeded";

export const DEFAULT_WEBHOOK_EVENTS: readonly WebhookEventType[] = [
  "approval.created",
  "finding.critical_high",
  "machine.offline",
  "budget.exceeded",
];

export const VALID_WEBHOOK_EVENTS = new Set<string>(DEFAULT_WEBHOOK_EVENTS);

export interface WebhookAlert {
  event: WebhookEventType | "test";
  severity: "info" | "warning" | "critical";
  title: string;
  message: string;
  engagementId?: string;
  engagementName?: string | undefined;
  timestamp: string;
  details?: Record<string, unknown>;
}

function isOnDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function formatWebhookPayload(
  url: string,
  alert: WebhookAlert,
): { headers: Record<string, string>; body: string } {
  let hostname = "";
  let pathname = "";
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {
    // treat as generic URL
  }

  if (isOnDomain(hostname, "discord.com") || isOnDomain(hostname, "discordapp.com") || pathname.includes("/api/webhooks/")) {
    const color =
      alert.severity === "critical" ? 0xdc2626 : alert.severity === "warning" ? 0xd97706 : 0x2b5946;
    const fields = [
      ...(alert.engagementName ? [{ name: "Engagement", value: alert.engagementName, inline: true }] : []),
      { name: "Event", value: alert.event, inline: true },
    ];
    return {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: `[${alert.severity.toUpperCase()}] ${alert.title}`,
        embeds: [
          {
            title: alert.title,
            description: alert.message,
            color,
            fields,
            timestamp: alert.timestamp,
          },
        ],
      }),
    };
  }

  if (isOnDomain(hostname, "hooks.slack.com")) {
    return {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: `*[${alert.severity.toUpperCase()}] ${alert.title}*\n${alert.message}`,
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*[${alert.severity.toUpperCase()}] ${alert.title}*\n${alert.message}`,
            },
          },
          ...(alert.engagementName
            ? [
                {
                  type: "context",
                  elements: [{ type: "mrkdwn", text: `Engagement: *${alert.engagementName}* · \`${alert.event}\`` }],
                },
              ]
            : []),
        ],
      }),
    };
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (hostname === "ntfy.sh" || hostname.endsWith(".ntfy.sh")) {
    headers.Title = alert.title;
    headers.Priority = alert.severity === "critical" ? "5" : alert.severity === "warning" ? "4" : "3";
  }

  return {
    headers,
    body: JSON.stringify(alert),
  };
}

export interface WebhookNotifierConfig {
  url?: string | undefined;
  events?: string[] | undefined;
  cooldownSec?: number | undefined;
  engagementWebhooks?: Record<string, EngagementWebhookOverride> | undefined;
}

export interface ResolvedWebhookConfig {
  url: string | undefined;
  events: string[];
  cooldownSec: number;
}

function addBoundedSet(set: Set<string>, value: string, maxSize: number): void {
  if (set.has(value)) {
    set.delete(value);
  } else if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

export class WebhookNotifier {
  private static readonly MAX_SEEN_FINDINGS = 10_000;
  private static readonly MAX_LAST_SENT_AT = 2_000;
  private static readonly MAX_BUDGET_ALERTED = 1_000;

  private readonly seenFindings = new Set<string>();
  private readonly machineStatuses = new Map<string, MachineStatus>();
  private readonly budgetAlerted = new Set<string>();
  private readonly lastSentAt = new Map<string, number>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly getConfig: () => WebhookNotifierConfig,
    private readonly stores: RiftorStores,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly nowMs: () => number = Date.now,
  ) {
    for (const eng of stores.listEngagements()) {
      for (const f of stores.listFindings(eng.id)) {
        addBoundedSet(this.seenFindings, f.id, WebhookNotifier.MAX_SEEN_FINDINGS);
      }
    }
    for (const m of stores.listMachines()) {
      this.machineStatuses.set(m.id, m.status);
    }
  }

  observe(event: ServerWsEvent): void {
    try {
      if (event.type === "engagement.deleted") {
        const prefix = `${event.engagementId}:`;
        for (const k of this.budgetAlerted) {
          if (k.startsWith(prefix)) this.budgetAlerted.delete(k);
        }
        for (const k of this.lastSentAt.keys()) {
          if (k.startsWith(prefix)) this.lastSentAt.delete(k);
        }
        return;
      }

      if (event.type === "finding.deleted") {
        this.seenFindings.delete(event.findingId);
        return;
      }
      if (event.type === "approval.created") {
        const apr = event.approval;
        const eng = this.stores.getEngagement(apr.engagementId);
        this.enqueue({
          event: "approval.created",
          severity: "warning",
          title: `Approval required: ${apr.title}`,
          message: `Kind: ${apr.kind.replaceAll("_", " ")} · Session: ${apr.sessionId}`,
          engagementId: apr.engagementId,
          engagementName: eng?.name,
          timestamp: apr.createdAt || new Date().toISOString(),
          details: { approvalId: apr.id, kind: apr.kind, sessionId: apr.sessionId },
        });
        return;
      }

      if (event.type === "finding.upserted") {
        const f = event.finding;
        if (this.seenFindings.has(f.id)) return;
        addBoundedSet(this.seenFindings, f.id, WebhookNotifier.MAX_SEEN_FINDINGS);
        if (f.severity !== "critical" && f.severity !== "high") return;
        const eng = this.stores.getEngagement(f.engagementId);
        this.enqueue({
          event: "finding.critical_high",
          severity: f.severity === "critical" ? "critical" : "warning",
          title: `[${f.severity.toUpperCase()}] #${f.number} ${f.title}`,
          message: f.endpoint ? `Endpoint: ${f.endpoint}` : "New high-severity finding logged.",
          engagementId: f.engagementId,
          engagementName: eng?.name,
          timestamp: f.createdAt || new Date().toISOString(),
          details: { findingId: f.id, number: f.number, severity: f.severity, endpoint: f.endpoint },
        });
        return;
      }

      if (event.type === "machine.updated") {
        const m = event.machine;
        const prev = this.machineStatuses.get(m.id);
        this.machineStatuses.set(m.id, m.status);
        if ((m.kind === "remote_daemon" || m.kind === "ssh") && prev === "online" && m.status === "offline") {
          this.enqueue({
            event: "machine.offline",
            severity: "warning",
            title: `Worker machine offline: ${m.name}`,
            message: `${m.kind === "remote_daemon" ? "Node daemon" : "SSH worker"} ${m.name} (${m.id}) transitioned offline.`,
            timestamp: m.updatedAt || new Date().toISOString(),
            details: { machineId: m.id, kind: m.kind },
          });
        }
        return;
      }

      if (event.type === "session.updated") {
        const eng = this.stores.getEngagement(event.session.engagementId);
        if (!eng?.budgetUsd || eng.budgetUsd <= 0) return;
        const totalSpend = this.stores
          .listSessions(eng.id)
          .reduce((sum, s) => sum + (s.costUsd || 0), 0);
        const key = `${eng.id}:${eng.budgetUsd}`;
        if (totalSpend < eng.budgetUsd) {
          this.budgetAlerted.delete(key);
          return;
        }
        if (this.budgetAlerted.has(key)) return;
        addBoundedSet(this.budgetAlerted, key, WebhookNotifier.MAX_BUDGET_ALERTED);
        this.enqueue({
          event: "budget.exceeded",
          severity: "critical",
          title: `Budget exceeded for ${eng.name}`,
          message: `Cumulative session spend $${totalSpend.toFixed(2)} reached limit $${eng.budgetUsd.toFixed(2)}.`,
          engagementId: eng.id,
          engagementName: eng.name,
          timestamp: new Date().toISOString(),
          details: { totalSpend, budgetUsd: eng.budgetUsd },
        });
      }
    } catch {
      // Never allow webhook observation errors to disrupt control-plane flows
    }
  }

  resolveConfig(engagementId?: string): ResolvedWebhookConfig {
    const cfg = this.getConfig();
    const override = engagementId ? cfg.engagementWebhooks?.[engagementId] : undefined;
    const url = override?.url?.trim() || cfg.url?.trim() || undefined;
    const events =
      override?.events !== undefined
        ? override.events
        : cfg.events && cfg.events.length > 0
          ? cfg.events
          : [...DEFAULT_WEBHOOK_EVENTS];
    const rawCooldown = override?.cooldownSec !== undefined ? override.cooldownSec : cfg.cooldownSec;
    const cooldownSec =
      typeof rawCooldown === "number" && Number.isFinite(rawCooldown) && rawCooldown > 0
        ? rawCooldown
        : 0;
    return { url, events, cooldownSec };
  }

  async sendTest(engagementId?: string): Promise<{ ok: boolean; status?: number; error?: string }> {
    const resolved = this.resolveConfig(engagementId);
    const url = resolved.url;
    if (!url) {
      return {
        ok: false,
        error: engagementId ? "No webhook URL configured for this engagement or globally" : "No webhook URL configured",
      };
    }

    const eng = engagementId ? this.stores.getEngagement(engagementId) : undefined;
    const alert: WebhookAlert = {
      event: "test",
      severity: "info",
      title: eng ? `Riftor webhook test notification (${eng.name})` : "Riftor webhook test notification",
      message: eng
        ? `Webhook delivery for engagement "${eng.name}" from Riftor Mission Control is working.`
        : "Webhook delivery from Riftor Mission Control is working.",
      ...(engagementId ? { engagementId } : {}),
      ...(eng?.name ? { engagementName: eng.name } : {}),
      timestamp: new Date(this.nowMs()).toISOString(),
    };
    const { headers, body } = formatWebhookPayload(url, alert);
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(5_000),
      });
      return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  private enqueue(alert: WebhookAlert): void {
    const resolved = this.resolveConfig(alert.engagementId);
    const url = resolved.url;
    if (!url) return;
    const allowed = new Set(resolved.events);
    if (alert.event !== "test" && !allowed.has(alert.event)) return;

    if (alert.event !== "test" && resolved.cooldownSec > 0) {
      const key = `${alert.engagementId ?? "global"}:${alert.event}`;
      const now = this.nowMs();
      const cooldownMs = resolved.cooldownSec * 1000;
      const last = this.lastSentAt.get(key);
      if (last !== undefined && now - last < cooldownMs) {
        return;
      }
      if (this.lastSentAt.has(key)) {
        this.lastSentAt.delete(key);
      } else if (this.lastSentAt.size >= WebhookNotifier.MAX_LAST_SENT_AT) {
        for (const [k, ts] of this.lastSentAt) {
          if (now - ts >= cooldownMs) this.lastSentAt.delete(k);
          if (this.lastSentAt.size < WebhookNotifier.MAX_LAST_SENT_AT) break;
        }
        while (this.lastSentAt.size >= WebhookNotifier.MAX_LAST_SENT_AT) {
          const oldest = this.lastSentAt.keys().next().value;
          if (oldest === undefined) break;
          this.lastSentAt.delete(oldest);
        }
      }
      this.lastSentAt.set(key, now);
    }

    const { headers, body } = formatWebhookPayload(url, alert);
    const task = Promise.resolve(
      this.fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(5_000),
      }),
    )
      .then(() => {})
      .catch(() => {})
      .finally(() => {
        this.inFlight.delete(task);
      });
    this.inFlight.add(task);
  }
}
