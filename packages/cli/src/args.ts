import { ACCESS_ROLES, type AccessRole, type ScopeMode } from "@riftor/contracts";

export interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Central flag registry: every CLI flag is either boolean or value-taking.
 * A new flag must be registered here, or `assertKnownFlags` rejects it at
 * dispatch — otherwise a missing value would silently read as "absent"
 * (e.g. `share create --engagement` minting an unpinned token).
 */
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
  "force",
]);

const VALUE_FLAGS = new Set([
  // Connection options
  "url",
  "host",
  "port",
  "ssh-port",
  "token",
  "data-dir",
  "timeout",
  // Command options
  "dir",
  "engagement",
  "role",
  "expires-hours",
  "name",
  "workdir",
  "machine-id",
  "target",
  "in-scope",
  "out-of-scope",
  "mode",
  "out",
  "ssh",
  "identity",
]);

function missingValue(key: string): Error {
  return new Error(`Invalid --${key} (missing value): expected a value, e.g. --${key} <value>`);
}

export function parseCliArgs(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let restPositional = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (restPositional || !arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      restPositional = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    const inlineValue = eq > 0 ? arg.slice(eq + 1) : undefined;
    if (BOOLEAN_FLAGS.has(key)) {
      if (inlineValue === undefined || inlineValue === "true") {
        flags[key] = true;
      } else if (inlineValue === "false") {
        flags[key] = false;
      } else {
        throw invalidFlag(key, inlineValue, "true or false");
      }
      continue;
    }
    if (VALUE_FLAGS.has(key)) {
      if (inlineValue !== undefined) {
        if (!inlineValue.trim()) throw missingValue(key);
        flags[key] = inlineValue;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw missingValue(key);
      if (!next.trim()) throw missingValue(key);
      flags[key] = next;
      i++;
      continue;
    }
    // Unknown flag: never consume the next argument (it may be a positional).
    // assertKnownFlags rejects it at dispatch with the command's usage.
    flags[key] = inlineValue ?? true;
  }
  return { positional, flags };
}

/**
 * Reads a value flag. A flag present without a usable value is an error,
 * never "absent" — that distinction is what keeps `--engagement` with a
 * forgotten ID from minting an unpinned token.
 */
export function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !v.trim()) throw missingValue(key);
  return v;
}

/** Reads a boolean flag; a stray string value (e.g. "false") is an error, not truthy. */
export function flagBool(flags: Record<string, string | boolean>, key: string): boolean {
  const v = flags[key];
  if (v === undefined) return false;
  if (typeof v !== "boolean") throw invalidFlag(key, v, "true or false");
  return v;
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
  for (const key of allowedSet) {
    if (!BOOLEAN_FLAGS.has(key) && !VALUE_FLAGS.has(key)) {
      throw new Error(`Flag --${key} is not registered as boolean or value-taking in args.ts`);
    }
    const v = flags[key];
    if (v === undefined) continue;
    if (BOOLEAN_FLAGS.has(key) && typeof v !== "boolean") throw invalidFlag(key, v, "true or false");
    if (VALUE_FLAGS.has(key) && (typeof v !== "string" || !v.trim())) throw missingValue(key);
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
