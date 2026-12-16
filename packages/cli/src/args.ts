import { ACCESS_ROLES, type AccessRole, type ScopeMode } from "@riftor/contracts";

export interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  "tailscale",
  "serve",
  "no-open",
  "help",
  "no-auth",
  "refresh",
  "json",
  "version",
  "check",
  "no-build",
  "no-auto-update",
  "log-requests",
  "token-stdin",
]);

export function parseCliArgs(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

export function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

/** Reject flags a command does not understand instead of silently ignoring them. */
export function assertKnownFlags(
  flags: Record<string, string | boolean>,
  allowed: readonly string[],
  usage: string,
): void {
  const allowedSet = new Set(["help", ...allowed]);
  const unknown = Object.keys(flags).filter((key) => !allowedSet.has(key));
  if (unknown.length > 0) {
    const rendered = unknown.map((key) => `--${key}`).join(", ");
    throw new Error(`Unknown flag${unknown.length === 1 ? "" : "s"} for this command: ${rendered}\nUsage: ${usage}`);
  }
}

function invalidFlag(flag: string, raw: string | boolean, expected: string): Error {
  const shown = raw === true ? "(missing value)" : `"${raw}"`;
  return new Error(`Invalid --${flag} ${shown}: expected ${expected}`);
}

/** A forgotten value must not quietly select the default directory. */
export function parseDataDir(raw: string | boolean | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) throw invalidFlag("data-dir", raw, "a directory");
  return raw;
}

export function parsePort(raw: string | boolean | undefined, flag = "port"): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) throw invalidFlag(flag, raw, "an integer between 1 and 65535");
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalidFlag(flag, raw, "an integer between 1 and 65535");
  }
  return port;
}

export function parseExpiresHours(raw: string | boolean | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw invalidFlag("expires-hours", raw, "a positive integer number of hours");
  }
  const hours = Number(raw);
  if (!Number.isSafeInteger(hours) || hours <= 0) {
    throw invalidFlag("expires-hours", raw, "a positive integer number of hours");
  }
  return hours;
}

/** Parses `--timeout <seconds>` into milliseconds, rejecting zero/negative/NaN values. */
export function parseTimeoutMs(raw: string | boolean | undefined, flag = "timeout"): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+(\.\d+)?$/.test(raw)) {
    throw invalidFlag(flag, raw, "a positive number of seconds");
  }
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw invalidFlag(flag, raw, "a positive number of seconds");
  }
  return Math.round(seconds * 1000);
}

export function parseRole(raw: string | boolean | undefined): AccessRole {
  if (raw === undefined) return "operator";
  if (typeof raw === "string" && (ACCESS_ROLES as readonly string[]).includes(raw)) return raw as AccessRole;
  throw invalidFlag("role", raw, "one of admin, operator, viewer");
}

export function parseScopeMode(raw: string | boolean | undefined): ScopeMode {
  if (raw === undefined) return "strict";
  if (raw === "strict" || raw === "flexible") return raw;
  throw invalidFlag("mode", raw, "one of strict, flexible");
}
