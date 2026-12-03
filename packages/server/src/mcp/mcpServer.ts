import { evaluateScopeHost, type AssetKind, type Scope } from "@riftor/contracts";
import type { WsHub } from "../api/wsHub.ts";
import type { RiftorStores } from "../db/stores.ts";
import type { SessionManager } from "../runtime/sessionManager.ts";

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: McpToolDef[] = [
  {
    name: "riftor_list_engagements",
    description: "List all active engagements in Riftor.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "riftor_scope_check",
    description: "Check whether a host/IP/URL is in scope for an engagement.",
    inputSchema: {
      type: "object",
      properties: {
        engagementId: { type: "string" },
        host: { type: "string" },
      },
      required: ["engagementId", "host"],
    },
  },
  {
    name: "riftor_asset_bulk_add",
    description: "Add or merge discovered assets into an engagement's shared Asset Graph.",
    inputSchema: {
      type: "object",
      properties: {
        engagementId: { type: "string" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string" },
              value: { type: "string" },
              parentValue: { type: "string" },
            },
            required: ["kind", "value"],
          },
        },
      },
      required: ["engagementId", "items"],
    },
  },
  {
    name: "riftor_finding_add",
    description: "Log a vulnerability finding into an engagement.",
    inputSchema: {
      type: "object",
      properties: {
        engagementId: { type: "string" },
        title: { type: "string" },
        severity: { type: "string" },
        description: { type: "string" },
        endpoint: { type: "string" },
        impact: { type: "string" },
        remediation: { type: "string" },
      },
      required: ["engagementId", "title"],
    },
  },
  {
    name: "riftor_list_machines",
    description: "List registered local and remote SSH machines with capabilities.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "riftor_delegate",
    description: "Spawn a Riftor agent session (recon, tester, analyst, operator) on a target machine.",
    inputSchema: {
      type: "object",
      properties: {
        engagementId: { type: "string" },
        role: { type: "string" },
        task: { type: "string" },
        machineId: { type: "string" },
        title: { type: "string" },
      },
      required: ["engagementId", "role", "task"],
    },
  },
];

export class RiftorMcpServer {
  constructor(
    private readonly stores: RiftorStores,
    private readonly sessionManager: SessionManager,
    private readonly wsHub: WsHub,
  ) {}

  async handleJsonRpc(body: unknown): Promise<Record<string, unknown> | null> {
    if (!body || typeof body !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const req = body as { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    const id = req.id ?? null;

    if (req.method === "notifications/initialized") {
      return null;
    }

    if (req.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          serverInfo: { name: "riftor", version: "1.0.0" },
          capabilities: { tools: {} },
        },
      };
    }

    if (req.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name || "");
      const args = (req.params?.arguments as Record<string, unknown>) ?? {};
      try {
        const text = await this.executeTool(name, args);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text }] },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(req.method)}` },
    };
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<string> {
    if (name === "riftor_list_engagements") {
      return JSON.stringify(this.stores.listEngagements(), null, 2);
    }

    if (name === "riftor_scope_check") {
      const eng = this.stores.getEngagement(String(args.engagementId));
      if (!eng) throw new Error("Engagement not found");
      const res = evaluateScopeHost(String(args.host || ""), eng.scope as Scope);
      return JSON.stringify(res);
    }

    if (name === "riftor_asset_bulk_add") {
      const engId = String(args.engagementId);
      const items = (Array.isArray(args.items) ? args.items : []) as Array<{
        kind: AssetKind;
        value: string;
        parentValue?: string;
      }>;
      const res = this.stores.bulkAddAssets(engId, items);
      for (const a of res.assets) {
        this.wsHub.broadcast({ type: "asset.upserted", asset: a });
      }
      return JSON.stringify({ createdCount: res.createdCount, totalReturned: res.assets.length });
    }

    if (name === "riftor_finding_add") {
      const engId = String(args.engagementId);
      const res = this.stores.addFinding(engId, {
        title: String(args.title || "Untitled Finding"),
        severity: (args.severity as "critical" | "high" | "medium" | "low" | "info") ?? "info",
        description: args.description ? String(args.description) : undefined,
        endpoint: args.endpoint ? String(args.endpoint) : undefined,
        impact: args.impact ? String(args.impact) : undefined,
        remediation: args.remediation ? String(args.remediation) : undefined,
      });
      this.wsHub.broadcast({ type: "finding.upserted", finding: res.finding });
      return JSON.stringify(res.finding);
    }

    if (name === "riftor_list_machines") {
      return JSON.stringify(this.stores.listMachines(), null, 2);
    }

    if (name === "riftor_delegate") {
      const session = await this.sessionManager.createSession({
        engagementId: String(args.engagementId),
        role: (args.role as "operator" | "planner" | "recon" | "tester" | "analyst") ?? "recon",
        machineId: args.machineId ? String(args.machineId) : undefined,
        title: args.title ? String(args.title) : undefined,
        initialPrompt: String(args.task),
      });
      return JSON.stringify(session);
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }
}
