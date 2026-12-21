import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { findTailscaleBinary, getTailscaleStatus, RiftorStores, resolveBundledAssetPaths } from "@riftor/server";
import { flagStr, parsePort } from "./args.ts";
import { envPort, normalizeBaseUrl } from "./client.ts";

export type DoctorLevel = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  title: string;
  level: DoctorLevel;
  detail: string;
  hint?: string;
}

export interface DoctorSummary {
  pass: number;
  warn: number;
  fail: number;
  ok: boolean;
}

const LEVEL_LABEL: Record<DoctorLevel, string> = { pass: "PASS", warn: "WARN", fail: "FAIL" };

export function summarizeDoctor(checks: readonly DoctorCheck[]): DoctorSummary {
  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const check of checks) summary[check.level]++;
  return { ...summary, ok: summary.fail === 0 };
}

export function formatDoctorCheck(check: DoctorCheck): string {
  const head = `[${LEVEL_LABEL[check.level]}] ${check.title.padEnd(10)} ${check.detail}`;
  return check.hint ? `${head}\n           hint: ${check.hint}` : head;
}

export function formatDoctorReport(checks: readonly DoctorCheck[]): string {
  const summary = summarizeDoctor(checks);
  return [
    ...checks.map(formatDoctorCheck),
    "",
    `${summary.pass} passed, ${summary.warn} warning(s), ${summary.fail} failed`,
  ].join("\n");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ─── Config file ────────────────────────────────────────────────────────────

export function inspectConfigFile(dataDir: string): DoctorCheck {
  const title = "config";
  const path = join(dataDir, "config.json");
  if (!existsSync(path)) {
    return {
      id: "config",
      title,
      level: "warn",
      detail: `no config.json at ${path}`,
      hint: "run `riftor start` once to create it (an auth token is minted on first run)",
    };
  }

  let mode: number | undefined;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    // Permission inspection is best effort on filesystems without POSIX modes.
  }
  const permText = mode === undefined ? "permissions unknown" : `permissions ${mode.toString(8).padStart(4, "0")}`;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return {
      id: "config",
      title,
      level: "fail",
      detail: `${path} is not valid JSON (${errorMessage(err)})`,
      hint: "fix the JSON, or delete the file deliberately to mint a new token on the next start",
    };
  }

  const token =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).authToken
      : undefined;
  if (typeof token !== "string" || token.trim().length === 0) {
    return {
      id: "config",
      title,
      level: "fail",
      detail: `${path} is missing a non-empty "authToken"`,
      hint: "restore the token from a backup, or delete the file deliberately to mint a new one",
    };
  }

  if (mode !== undefined && (mode & 0o077) !== 0) {
    return {
      id: "config",
      title,
      level: "warn",
      detail: `${path} is valid but ${permText} (readable by group/others)`,
      hint: `chmod 600 ${path}`,
    };
  }

  return { id: "config", title, level: "pass", detail: `${path} valid (${permText})` };
}

// ─── Web UI bundle ──────────────────────────────────────────────────────────

export function inspectWebDist(webDistPath: string): DoctorCheck {
  const indexPath = join(webDistPath, "index.html");
  if (existsSync(indexPath)) {
    return { id: "web", title: "web ui", level: "pass", detail: `bundle present at ${webDistPath}` };
  }
  return {
    id: "web",
    title: "web ui",
    level: "fail",
    detail: `built web UI missing (${indexPath})`,
    hint: "run `bun run build` (or `bun run --cwd packages/web build`) before starting the control plane",
  };
}

// ─── Port ──────────────────────────────────────────────────────────────────

export async function isPortFree(host: string, port: number): Promise<boolean> {
  return await new Promise<boolean>((resolvePromise) => {
    const srv = createServer();
    srv.once("error", () => resolvePromise(false));
    srv.once("listening", () => srv.close(() => resolvePromise(true)));
    srv.listen({ host, port, exclusive: true });
  });
}

export async function probeRiftorHealth(
  host: string,
  port: number,
  timeoutMs = 1500,
): Promise<{ ok: boolean; version?: string | undefined } | null> {
  const urlHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  try {
    const res = await fetch(`http://${urlHost}:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 503 is also an answer: the server runs, but can't read its database.
    if (!res.ok && res.status !== 503) return null;
    const data = (await res.json()) as { service?: string; version?: string };
    return data.service === "riftor" ? { ok: res.ok, version: data.version } : null;
  } catch {
    return null;
  }
}

export async function inspectPort(host: string, port: number): Promise<DoctorCheck> {
  if (await isPortFree(host, port)) {
    return { id: "port", title: "port", level: "pass", detail: `${host}:${port} available` };
  }
  const health = await probeRiftorHealth(host, port);
  if (health && !health.ok) {
    return {
      id: "port",
      title: "port",
      level: "fail",
      detail: `Riftor is running on ${host}:${port} but can't read its database`,
      hint: "restart it, and check the sqlite result below",
    };
  }
  if (health) {
    return {
      id: "port",
      title: "port",
      level: "pass",
      detail: `${host}:${port} already served by Riftor${health.version ? ` ${health.version}` : ""} (control plane running)`,
    };
  }
  return {
    id: "port",
    title: "port",
    level: "warn",
    detail: `${host}:${port} is in use by another process`,
    hint: "stop that process, or start Riftor with `--port <other>`",
  };
}

// ─── Tailscale ─────────────────────────────────────────────────────────────

export async function inspectTailscale(port: number): Promise<DoctorCheck> {
  if (!findTailscaleBinary()) {
    return {
      id: "tailscale",
      title: "tailscale",
      level: "warn",
      detail: "Tailscale CLI not found",
      hint: "optional: install Tailscale for remote access (https://tailscale.com/download)",
    };
  }
  const ts = await getTailscaleStatus(port, "loopback");
  if (!ts.running) {
    return {
      id: "tailscale",
      title: "tailscale",
      level: "warn",
      detail: `installed but not running (state=${ts.backendState})${ts.error ? `: ${ts.error}` : ""}`,
      hint: "run `tailscale up` to enable remote access",
    };
  }
  return {
    id: "tailscale",
    title: "tailscale",
    level: "pass",
    detail: `running${ts.self?.dnsName ? ` as ${ts.self.dnsName}` : ""}`,
  };
}

// ─── SQLite + evidence chain ───────────────────────────────────────────────

function inspectEvidenceChains(db: Database, dataDir: string): DoctorCheck {
  try {
    const hasEngagements = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'engagements'")
      .get();
    if (!hasEngagements) {
      return {
        id: "evidence",
        title: "evidence",
        level: "warn",
        detail: "database has no engagements table yet",
        hint: "run `riftor start` once to migrate the schema",
      };
    }

    const stores = new RiftorStores(db, dataDir);
    const engagements = stores.listEngagements();
    if (engagements.length === 0) {
      return { id: "evidence", title: "evidence", level: "pass", detail: "no engagements, nothing to verify" };
    }

    let totalEvidence = 0;
    const broken: string[] = [];
    for (const engagement of engagements) {
      const result = stores.verifyEvidenceChain(engagement.id);
      totalEvidence += result.count;
      if (!result.valid) {
        broken.push(
          `${engagement.name} (${engagement.id})${result.brokenAtId ? ` broken at ${result.brokenAtId}` : ""}`,
        );
      }
    }

    if (broken.length > 0) {
      return {
        id: "evidence",
        title: "evidence",
        level: "fail",
        detail: `broken evidence chain: ${broken.join(", ")}`,
        hint: "do not delete evidence rows; restore the affected engagement from an archive/backup",
      };
    }
    return {
      id: "evidence",
      title: "evidence",
      level: "pass",
      detail: `${engagements.length} engagement chain(s) valid (${totalEvidence} evidence row(s))`,
    };
  } catch (err) {
    return {
      id: "evidence",
      title: "evidence",
      level: "warn",
      detail: `could not verify evidence chains: ${errorMessage(err)}`,
      hint: "if the database schema is older, run `riftor start` once to migrate it",
    };
  }
}

export function inspectDatabase(dbPath: string, dataDir: string): DoctorCheck[] {
  if (!existsSync(dbPath)) {
    return [
      {
        id: "sqlite",
        title: "sqlite",
        level: "warn",
        detail: `no database at ${dbPath}`,
        hint: "it is created on first `riftor start`",
      },
    ];
  }

  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const results = rows.map((row) => String(Object.values(row)[0] ?? ""));
    if (results.length !== 1 || results[0] !== "ok") {
      return [
        {
          id: "sqlite",
          title: "sqlite",
          level: "fail",
          detail: `integrity_check reported problems: ${results.slice(0, 3).join("; ")}`,
          hint: `back up ${dbPath}, then inspect it with \`sqlite3 <db> 'PRAGMA integrity_check;'\``,
        },
      ];
    }
    return [
      { id: "sqlite", title: "sqlite", level: "pass", detail: `integrity_check ok (${dbPath})` },
      inspectEvidenceChains(db, dataDir),
    ];
  } catch (err) {
    return [
      {
        id: "sqlite",
        title: "sqlite",
        level: "fail",
        detail: `could not open ${dbPath}: ${errorMessage(err)}`,
        hint: "check file permissions; if the schema is old, run `riftor start` once to migrate it",
      },
    ];
  } finally {
    db?.close();
  }
}

// ─── Aggregate ────────────────────────────────────────────────────────────

export interface DoctorOptions {
  dataDir: string;
  host: string;
  port: number;
  webDistPath?: string;
  dbPath?: string;
}

/**
 * Resolves what doctor checks the same way `start` and client commands do:
 * flags beat `RIFTOR_HOST`/`RIFTOR_PORT`/`RIFTOR_DATA_DIR`/`RIFTOR_DB_PATH`,
 * which beat the defaults. Unlike `resolveClientTarget` this never reads the
 * auth token, so a corrupt config is reported by the config check instead of
 * aborting doctor.
 */
export function resolveDoctorTarget(
  flags: Record<string, string | boolean>,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): Required<Omit<DoctorOptions, "webDistPath">> {
  const dataDir = resolve(flagStr(flags, "data-dir") || env.RIFTOR_DATA_DIR || join(home, ".riftor"));
  const rawUrl = flagStr(flags, "url");
  const parsedUrl = rawUrl ? new URL(normalizeBaseUrl(rawUrl)) : undefined;
  const host = parsedUrl?.hostname ?? flagStr(flags, "host") ?? env.RIFTOR_HOST ?? "127.0.0.1";
  const port = parsedUrl
    ? parsedUrl.port
      ? Number(parsedUrl.port)
      : parsedUrl.protocol === "https:"
        ? 443
        : 80
    : (parsePort(flags.port) ?? envPort(env.RIFTOR_PORT) ?? 4777);
  const dbPath = resolve(env.RIFTOR_DB_PATH || join(dataDir, "riftor.db"));
  return { dataDir, host, port, dbPath };
}

/** Resolves the built Web UI location the same way the server does. */
export function resolveDoctorWebDist(repoRoot: string): string {
  return resolveBundledAssetPaths(process.execPath, repoRoot).webDistPath;
}

export async function runDoctor(opts: DoctorOptions): Promise<DoctorCheck[]> {
  const webDistPath = opts.webDistPath ?? resolveDoctorWebDist(repoRootForCli());
  return [
    inspectConfigFile(opts.dataDir),
    inspectWebDist(webDistPath),
    await inspectPort(opts.host, opts.port),
    await inspectTailscale(opts.port),
    ...inspectDatabase(opts.dbPath ?? join(opts.dataDir, "riftor.db"), opts.dataDir),
  ];
}

/** Repository root when running from source; the bundled assets resolver handles binaries. */
export function repoRootForCli(): string {
  return join(import.meta.dir, "..", "..", "..");
}
