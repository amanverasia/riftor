import { existsSync } from "node:fs";
import type { BindMode, TailscalePeer, TailscaleStatus } from "@riftor/contracts";
import { omitUndefined } from "@riftor/contracts";
import { runProcessWithTimeout } from "../runtime/sshTransport.ts";

const TAILSCALE_PATHS = [
  "/opt/homebrew/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/usr/local/bin/tailscale",
  "/usr/bin/tailscale",
];

export function findTailscaleBinary(): string | null {
  for (const p of TAILSCALE_PATHS) {
    if (existsSync(p)) return p;
  }
  const fromPath = Bun.which("tailscale");
  return fromPath ?? null;
}

export function extractJsonObject<T = Record<string, unknown>>(stdout: string): T {
  const idx = stdout.indexOf("{");
  if (idx < 0) throw new Error("No JSON object in Tailscale output");
  return JSON.parse(stdout.slice(idx)) as T;
}

export function parseTailscaleStatusOutput(
  stdout: string,
  port: number,
  bindMode: BindMode,
  serveUrl?: string,
): TailscaleStatus {
  const raw = extractJsonObject<{
    BackendState?: string;
    Self?: {
      HostName?: string;
      DNSName?: string;
      TailscaleIPs?: string[];
      OS?: string;
      Capabilities?: string[];
    };
    Peer?: Record<
      string,
      {
        ID?: string;
        HostName?: string;
        DNSName?: string;
        OS?: string;
        TailscaleIPs?: string[];
        Online?: boolean;
        Tags?: string[];
      }
    >;
  }>(stdout);

  const backendState = raw.BackendState || "Unknown";
  const running = backendState === "Running";
  const selfDns = (raw.Self?.DNSName || "").replace(/\.$/, "");
  const selfIps = raw.Self?.TailscaleIPs || [];
  const ipv4 = selfIps.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
  const caps = raw.Self?.Capabilities || [];
  const httpsCapable = caps.some((c) => c === "https" || c.includes("/cap/https"));

  const peers: TailscalePeer[] = Object.values(raw.Peer || {})
    .map((p) => ({
      id: String(p.ID || p.HostName || ""),
      hostName: String(p.HostName || "peer"),
      dnsName: String(p.DNSName || "").replace(/\.$/, ""),
      os: String(p.OS || "unknown"),
      ips: Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : [],
      online: Boolean(p.Online),
      tags: Array.isArray(p.Tags) ? p.Tags : [],
    }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName));

  return omitUndefined<TailscaleStatus>({
    installed: true,
    running,
    backendState,
    bindMode,
    self: raw.Self
      ? {
          hostName: String(raw.Self.HostName || ""),
          dnsName: selfDns,
          ips: selfIps,
          os: String(raw.Self.OS || process.platform),
          httpsCapable,
        }
      : undefined,
    peers,
    serveUrl,
    reachableUrls: {
      local: `http://127.0.0.1:${port}`,
      ...(bindMode !== "loopback" && ipv4 ? { tailscaleIp: `http://${ipv4}:${port}` } : {}),
      ...(bindMode !== "loopback" && selfDns ? { tailscaleDns: `http://${selfDns}:${port}` } : {}),
      ...(serveUrl ? { serve: serveUrl } : {}),
    },
  });
}

async function detectServeUrl(bin: string, port: number): Promise<string | undefined> {
  try {
    const { stdout, code, timedOut } = await runProcessWithTimeout([bin, "serve", "status", "--json"], {
      timeoutMs: 5_000,
    });
    if (timedOut || code !== 0 || !stdout.includes("{")) return undefined;
    const raw = extractJsonObject<{
      Web?: Record<
        string,
        {
          Handlers?: Record<string, { Proxy?: string }>;
        }
      >;
    }>(stdout);
    const needle = `:${port}`;
    for (const [hostPort, cfg] of Object.entries(raw.Web || {})) {
      const handlers = Object.values(cfg.Handlers || {});
      if (handlers.some((h) => h.Proxy?.includes(needle))) {
        const host = hostPort.replace(/:443$/, "");
        return `https://${host}`;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function getTailscaleStatus(port: number, bindMode: BindMode): Promise<TailscaleStatus> {
  const bin = findTailscaleBinary();
  if (!bin) {
    return {
      installed: false,
      running: false,
      backendState: "NotInstalled",
      bindMode,
      peers: [],
      reachableUrls: { local: `http://127.0.0.1:${port}` },
      error: "tailscale CLI binary not found on host",
    };
  }

  try {
    const { stdout, stderr, code, timedOut } = await runProcessWithTimeout([bin, "status", "--json"], {
      timeoutMs: 5_000,
    });
    if (timedOut) {
      return {
        installed: true,
        running: false,
        backendState: "Error",
        bindMode,
        peers: [],
        reachableUrls: { local: `http://127.0.0.1:${port}` },
        error: "tailscale status timed out after 5000ms",
      };
    }
    if (code !== 0 && !stdout.includes("{")) {
      return {
        installed: true,
        running: false,
        backendState: "Stopped",
        bindMode,
        peers: [],
        reachableUrls: { local: `http://127.0.0.1:${port}` },
        error: stderr.trim() || `tailscale status exited ${code}`,
      };
    }
    const serveUrl = await detectServeUrl(bin, port);
    return parseTailscaleStatusOutput(stdout, port, bindMode, serveUrl);
  } catch (err) {
    return {
      installed: true,
      running: false,
      backendState: "Error",
      bindMode,
      peers: [],
      reachableUrls: { local: `http://127.0.0.1:${port}` },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function configureTailscaleServe(
  port: number,
  enable: boolean,
  bindMode: BindMode,
  httpsPort = 443,
): Promise<{ ok: boolean; status: TailscaleStatus; error?: string }> {
  const bin = findTailscaleBinary();
  if (!bin) {
    const status = await getTailscaleStatus(port, bindMode);
    return { ok: false, status, error: "tailscale CLI not found" };
  }

  const args = enable
    ? ["serve", "--bg", `--https=${httpsPort}`, `http://127.0.0.1:${port}`]
    : ["serve", `--https=${httpsPort}`, "off"];

  const { stdout, stderr, code, timedOut } = await runProcessWithTimeout([bin, ...args], {
    timeoutMs: 10_000,
  });
  const status = await getTailscaleStatus(port, bindMode);
  if (timedOut) {
    return {
      ok: false,
      status,
      error: "tailscale serve timed out after 10000ms",
    };
  }
  if (code !== 0) {
    return {
      ok: false,
      status,
      error: (stderr || stdout).trim() || `tailscale serve exited with code ${code}`,
    };
  }
  return { ok: true, status };
}
