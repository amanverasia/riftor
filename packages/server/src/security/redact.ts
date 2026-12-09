type Category = "BEARER" | "BASIC_AUTH" | "AUTH_TOKEN" | "COOKIE" | "JWT" | "API_KEY" | "PRIVATE_KEY" | "LOCAL_PATH" | "PASSWORD" | "SECRET";

interface Match {
  category: Category;
  value: string;
  /** Offset of `value` in the scanned text, or -1 when it cannot be located. */
  index: number;
}

/** Values that are never secrets: booleans, nulls, type names and masks. */
const LITERALS = new Set([
  "true", "false", "null", "nil", "none", "undefined", "nan", "void", "empty",
  "string", "number", "boolean", "object", "any", "int", "str", "bool",
  "redacted",
]);

function isLiteral(value: string): boolean {
  return LITERALS.has(value.toLowerCase()) || /^([*xX.\u2022-])\1*$/.test(value) || /^\[REDACTED_[A-Z_]+_\d+\]$/.test(value);
}

/**
 * Object keys whose values are secrets regardless of what the value looks like
 * (`{ password: "hunter2" }`, `{ Authorization: "opaque" }`). Keys are compared
 * after lowercasing and dropping `-`, `_`, `.` and spaces, so `X-Api-Key`,
 * `x_api_key` and `xApiKey` are the same key. Matching is exact (anchored), never
 * substring: `tokenCount`, `inputTokens`, `authorSessionId` and riftor's own
 * `sessionId` stay visible. `auth`, `session` and `key` are deliberately absent:
 * riftor uses them for readiness states (`auth: "ok"`) and agent sessions.
 */
const SENSITIVE_KEYS: Record<string, Category> = {
  password: "PASSWORD", passwd: "PASSWORD", pwd: "PASSWORD", passphrase: "PASSWORD",
  secret: "SECRET", clientsecret: "SECRET", apisecret: "SECRET", secretkey: "SECRET",
  secretaccesskey: "SECRET", awssecretaccesskey: "SECRET", sessionsecret: "SECRET",
  webhooksecret: "SECRET", credential: "SECRET", credentials: "SECRET",
  token: "AUTH_TOKEN", accesstoken: "AUTH_TOKEN", refreshtoken: "AUTH_TOKEN", idtoken: "AUTH_TOKEN",
  authtoken: "AUTH_TOKEN", sessiontoken: "AUTH_TOKEN", xauthtoken: "AUTH_TOKEN",
  authorization: "AUTH_TOKEN", proxyauthorization: "AUTH_TOKEN",
  csrftoken: "AUTH_TOKEN", xcsrftoken: "AUTH_TOKEN", xsrftoken: "AUTH_TOKEN", xxsrftoken: "AUTH_TOKEN",
  bearer: "BEARER", bearertoken: "BEARER",
  cookie: "COOKIE", cookies: "COOKIE", setcookie: "COOKIE",
  sessionid: "COOKIE", phpsessid: "COOKIE", jsessionid: "COOKIE", aspnetsessionid: "COOKIE", connectsid: "COOKIE",
  apikey: "API_KEY", xapikey: "API_KEY",
  privatekey: "PRIVATE_KEY",
};

/** Final word(s) of a compound key (`dbPassword`, `github_token`, `shodanApiKey`). */
const SENSITIVE_SUFFIXES: Array<[string[], Category]> = [
  [["password"], "PASSWORD"], [["passwd"], "PASSWORD"], [["passphrase"], "PASSWORD"],
  [["secret"], "SECRET"], [["secret", "key"], "SECRET"],
  [["token"], "AUTH_TOKEN"],
  [["api", "key"], "API_KEY"], [["apikey"], "API_KEY"],
  [["private", "key"], "PRIVATE_KEY"],
];

/** Riftor's own camelCase agent-session reference, not a target session cookie. */
const INTERNAL_KEYS = new Set(["sessionId"]);

export function sensitiveKeyCategory(key: string): Category | undefined {
  if (INTERNAL_KEYS.has(key)) return undefined;
  const exact = SENSITIVE_KEYS[key.toLowerCase().replace(/[-_.\s]/g, "")];
  if (exact) return exact;
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[-_.\s]+/).filter(Boolean);
  for (const [suffix, category] of SENSITIVE_SUFFIXES) {
    if (words.length > suffix.length && suffix.every((word, i) => words[words.length - suffix.length + i] === word)) {
      return category;
    }
  }
  return undefined;
}

/** `{ name: "Authorization", value: "…" }` header/cookie pairs (HAR, Caido, Playwright). */
function pairCategory(value: object): Category | undefined {
  const { name, value: pairValue } = value as { name?: unknown; value?: unknown };
  return typeof name === "string" && pairValue !== undefined ? sensitiveKeyCategory(name) : undefined;
}

/**
 * Short or purely alphabetic values ("1", "admin", "hunter") also occur as ordinary
 * words, so replacing them everywhere would corrupt the report. They are only
 * redacted where they were found next to their key or header.
 */
function isWeak(value: string): boolean {
  return value.length < 8 || (/^[A-Za-z]+$/.test(value) && value.length < 12);
}

function authCategory(scheme: string): Category {
  if (scheme.toLowerCase() === "bearer") return "BEARER";
  if (scheme.toLowerCase() === "basic") return "BASIC_AUTH";
  return "AUTH_TOKEN";
}

function cookieValues(header: string): string[] {
  return [...header.matchAll(/(?:^|;\s*)[\w.-]+\s*=\s*(?:"([^"]+)"|([^;\s'"]+))/g)]
    .map((match) => (match[1] ?? match[2]!).replace(/[.,]+$/, ""))
    .filter(Boolean);
}

/**
 * Case-sensitive macOS roots and exact lowercase POSIX OS/operator roots that
 * identify a local filesystem path rather than an HTTP route.
 */
const CASE_SENSITIVE_LOCAL_ROOTS = new Set(["Users", "Volumes", "Library", "Applications"]);
const POSIX_LOCAL_ROOTS = new Set(["home", "root", "tmp", "private", "var", "mnt", "media", "srv", "opt"]);

const HTTP_REQUEST_LINE_RE = /\b(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|CONNECT|TRACE)\s+$/;
const HTTP_URL_HEADER_RE = /\b(?:location|referer|origin|x-original-url|x-rewrite-url)\s*:\s*$/i;

function isLikelyLocalPath(value: string, text: string, index: number): boolean {
  // file:// URLs, Windows drive paths and UNC shares are always local paths.
  if (!value.startsWith("/")) return true;
  if (value.startsWith("//")) return false;
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  const before = text.slice(lineStart, index);
  if (HTTP_REQUEST_LINE_RE.test(before) || HTTP_URL_HEADER_RE.test(before)) return false;
  const segments = value.split("/").filter(Boolean);
  if (segments.length < 2) return false;
  return CASE_SENSITIVE_LOCAL_ROOTS.has(segments[0]!) || POSIX_LOCAL_ROOTS.has(segments[0]!);
}

function isLikelyAwsSecretKey(token: string): boolean {
  if (token.startsWith("/") || token.endsWith("/")) return false;
  if ((token.match(/\//g) ?? []).length > 2) return false;
  if (/^[0-9a-fA-F]{40}$/.test(token)) return false;
  if (/[a-z]{9,}/.test(token)) return false;
  if ((token.match(/[A-Z]/g) ?? []).length < 2) return false;
  if ((token.match(/[a-z]/g) ?? []).length < 2) return false;
  if (!/[0-9]/.test(token)) return false;
  return new Set(token).size >= 16;
}

function* discover(text: string): Iterable<Match> {
  for (const match of text.matchAll(
    /\b(authorization|proxy-authorization|x-api-key|x-auth-token|set-cookie|cookie)(["']?)\s*:[ \t]*/gi,
  )) {
    const [, name, keyQuote] = match;
    const from = match.index + match[0].length;
    const header = text.slice(from).split(/\r?\n/, 1)[0]!;
    const field = name!.toLowerCase();
    const previous = text[match.index - 1];
    const quotedFlag = !keyQuote && (previous === "'" || previous === '"') ? previous : undefined;
    const trimmed = header.trim();
    const value = keyQuote && trimmed.startsWith(keyQuote)
      ? trimmed.slice(1).split(keyQuote, 1)[0]!
      : quotedFlag ? trimmed.split(quotedFlag, 1)[0]! : trimmed;
    if (field === "cookie" || field === "set-cookie") {
      const values = cookieValues(value);
      let cursor = from;
      for (const secret of field === "set-cookie" ? values.slice(0, 1) : values) {
        const index = text.indexOf(secret, cursor);
        if (index >= 0) cursor = index + secret.length;
        yield { category: "COOKIE", value: secret, index };
      }
      continue;
    }
    const [first, second] = value.split(/\s+/, 2);
    if (field === "authorization" || field === "proxy-authorization") {
      if (first && second) {
        const secret = (/^digest$/i.test(first) ? value.slice(first.length).trim() : second).replace(/[.,]+$/, "");
        yield { category: authCategory(first), value: secret, index: text.indexOf(secret, from) };
      } else if (first) {
        const secret = first.replace(/[.,]+$/, "");
        yield { category: "AUTH_TOKEN", value: secret, index: text.indexOf(secret, from) };
      }
    } else if (first) {
      const secret = first.replace(/[.,]+$/, "");
      yield { category: field === "x-api-key" ? "API_KEY" : "AUTH_TOKEN", value: secret, index: text.indexOf(secret, from) };
    }
  }

  for (const match of text.matchAll(
    /(?:^|\s)(-b|--cookie|-u|--user)(?:\s+|=)('([^']*)'|"([^"]*)"|([^\s]+))/gm,
  )) {
    const [, flags, , quotedSingle, quotedDouble, bare] = match;
    const value = quotedSingle ?? quotedDouble ?? bare ?? "";
    if (flags === "-u" || flags === "--user") {
      if (value && !value.startsWith("-")) yield { category: "BASIC_AUTH", value, index: text.indexOf(value, match.index) };
    } else {
      let cursor = match.index;
      for (const secret of cookieValues(value)) {
        const index = text.indexOf(secret, cursor);
        if (index >= 0) cursor = index + secret.length;
        yield { category: "COOKIE", value: secret, index };
      }
    }
  }

  for (const match of text.matchAll(
    /\b(?:[a-z0-9]+[_-])*(api[_-]?key|token|password|passwd|pwd|passphrase|secret(?:[_-]?access)?(?:[_-]?key)?|session[_-]?id|account[_-]?key|shared[_-]?access[_-]?key|sig)["']?\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^&;\s,)"'`{}\[\]<>]+))/gi,
  )) {
    const [, name, doubleQuoted, singleQuoted, bare] = match;
    const field = name!.toLowerCase();
    const value = doubleQuoted ?? singleQuoted ?? bare?.replace(/[.,]+$/, "");
    if (!value) continue;
    const category = field.startsWith("session") ? "COOKIE"
      : field.startsWith("api") || field.startsWith("secret") || field.includes("key") || field === "sig" ? "API_KEY"
      : field === "token" ? "AUTH_TOKEN"
      : "PASSWORD";
    yield { category, value, index: match.index + match[0].lastIndexOf(value) };
  }

  // camelCase keys (`accessToken=`, `"clientSecret":`, `dbPassword:`), which the
  // delimiter-based pattern above cannot anchor on. Case-sensitive so that only a
  // capitalised suffix of a lowercase-initial identifier matches.
  for (const match of text.matchAll(
    /\b[a-z][a-zA-Z0-9]*(Token|Password|Passwd|Passphrase|Secret|SecretKey|ApiKey|PrivateKey)["']?\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^&;\s,)"'`{}\[\]<>]+))/g,
  )) {
    const [, name, doubleQuoted, singleQuoted, bare] = match;
    const value = doubleQuoted ?? singleQuoted ?? bare?.replace(/[.,]+$/, "");
    if (!value) continue;
    const category = name === "Token" ? "AUTH_TOKEN" : name!.startsWith("Pass") ? "PASSWORD" : "API_KEY";
    yield { category, value, index: match.index + match[0].lastIndexOf(value) };
  }

  // Credentials embedded in URLs and connection strings: scheme://user:password@host.
  // The username may be empty (redis://:password@host, mongodb://:password@host).
  for (const match of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@"'<>]*:([^\s\/@"'<>]+)@/gi)) {
    const value = match[1]!;
    yield { category: "PASSWORD", value, index: match.index + match[0].length - 1 - value.length };
  }

  const patterns: Array<[Category, RegExp]> = [
    // Complete PEM/PGP blocks, or a truncated block with no END line (redact to the end).
    ["PRIVATE_KEY", /-----BEGIN ((?:[A-Z0-9]+ )*(?:PRIVATE KEY(?: BLOCK)?))-----(?:[\s\S]*?-----END \1-----|[\s\S]*)/g],
    ["JWT", /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.(?:[A-Za-z0-9_-]+\b|(?=$|[\s"']))/g],
    ["API_KEY", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|sk-[A-Za-z0-9_-]{8,}|[spr]k_(?:test|live)_[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9-]{6,}|GOCSPX-[A-Za-z0-9_-]{6,}|whsec_[A-Za-z0-9]{6,}|npm_[A-Za-z0-9]{6,}|glpat[_-][A-Za-z0-9_-]{6,})\b|\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
    ["LOCAL_PATH", /\bfile:\/\/[^\s"'<>()[\]{}`]+/gi],
    ["LOCAL_PATH", /(?<=["'])(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/)[^"'\r\n]+(?=["'])/g],
    ["LOCAL_PATH", /(?<![\w/])(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/))[^\s"'<>()[\]{}`]+/g],
  ];
  for (const [category, regex] of patterns) {
    for (const match of text.matchAll(regex)) {
      const value = category === "LOCAL_PATH" ? match[0].replace(/[.,;]+$/, "") : match[0];
      if (category === "LOCAL_PATH" && !isLikelyLocalPath(value, text, match.index)) continue;
      yield { category, value, index: match.index };
    }
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9/+=_-])([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=_-])/g)) {
    const token = match[1]!;
    if (isLikelyAwsSecretKey(token)) {
      yield { category: "API_KEY", value: token, index: match.index };
    }
  }
}

/**
 * Copy `value`, passing every string leaf to `apply` together with the category of
 * the nearest enclosing sensitive key, if any. Everything below a sensitive key
 * (nested objects and arrays included) inherits it. `direct` is true when the string
 * is the key's own value (or an element of an array that is): only those may be
 * replaced elsewhere in the payload, so that e.g. a cookie's `domain` nested under
 * `cookies` is hidden in place without rewriting every URL on that host.
 * Non-string scalars (numbers, booleans, null) are returned unchanged, so usage
 * metrics and flags stay readable.
 */
function walkStrings(
  value: unknown,
  apply: (text: string, sensitive: Category | undefined, direct: boolean) => string,
  sensitive?: Category,
  direct = false,
): unknown {
  if (typeof value === "string") return apply(value, sensitive, direct);
  if (Array.isArray(value)) return value.map((item) => walkStrings(item, apply, sensitive, direct));
  if (value && typeof value === "object") {
    const pair = sensitive ? undefined : pairCategory(value);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (sensitive) return [key, walkStrings(item, apply, sensitive, false)];
      const category = pair && key === "value" ? pair : sensitiveKeyCategory(key);
      return [key, walkStrings(item, apply, category, category !== undefined)];
    }));
  }
  return value;
}

/** A value found under a sensitive key that is worth replacing. */
function isKeyedSecret(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && !isLiteral(trimmed);
}

interface Span {
  start: number;
  end: number;
  value: string;
}

export class ReportRedactor {
  private readonly replacements = new Map<string, { category: Category; placeholder: string; weak: boolean }>();
  private readonly counters: Partial<Record<Category, number>> = {};
  private readonly counts: Partial<Record<Category, number>> = {};
  private total = 0;

  get summary() {
    return { totalReplacements: this.total, byCategory: { ...this.counts } };
  }

  /** `weak` values are only replaced where found; any strong sighting makes them global. */
  private register(value: string, category: Category, weak: boolean): void {
    const existing = this.replacements.get(value);
    if (existing) {
      existing.weak &&= weak;
      return;
    }
    const number = (this.counters[category] ?? 0) + 1;
    this.counters[category] = number;
    this.replacements.set(value, { category, placeholder: `[REDACTED_${category}_${number}]`, weak });
  }

  /**
   * Return a redacted deep copy of `data`; the input is never mutated. Secrets are
   * found by content (headers, tokens, keys, paths inside any string) and by
   * object key: a string under a sensitive key (see `SENSITIVE_KEYS`) is replaced
   * whole, at any nesting depth below that key.
   */
  redact<T>(data: T): T {
    walkStrings(data, (text, sensitive, direct) => {
      for (const { value, category } of discover(text)) {
        if (!value || isLiteral(value)) continue;
        this.register(value, category, isWeak(value));
      }
      if (sensitive && isKeyedSecret(text)) this.register(text, sensitive, !direct || isWeak(text));
      return text;
    });
    if (this.replacements.size === 0) return data;

    // Strong values are replaced wherever they appear; weak ones only where they were discovered.
    const alternatives = [...this.replacements.entries()]
      .filter(([, replacement]) => !replacement.weak)
      .map(([value]) => value)
      .sort((left, right) => right.length - left.length)
      .map((value) => {
        const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const start = /^\w/.test(value) ? "(?<!\\w)" : "";
        const end = /\w$/.test(value) ? "(?!\\w)" : "";
        return start + escaped + end;
      });
    const secrets = alternatives.length ? new RegExp(alternatives.join("|"), "g") : undefined;

    return walkStrings(data, (text, sensitive) => {
      if (sensitive && isKeyedSecret(text)) {
        const replacement = this.replacements.get(text)!;
        this.total++;
        this.counts[replacement.category] = (this.counts[replacement.category] ?? 0) + 1;
        return replacement.placeholder;
      }
      const spans: Span[] = [];
      for (const { value, index } of discover(text)) {
        if (index >= 0 && this.replacements.get(value)?.weak) spans.push({ start: index, end: index + value.length, value });
      }
      if (secrets) {
        for (const match of text.matchAll(secrets)) {
          spans.push({ start: match.index, end: match.index + match[0].length, value: match[0] });
        }
      }
      if (spans.length === 0) return text;
      spans.sort((left, right) => left.start - right.start || right.end - left.end);
      let output = "";
      let cursor = 0;
      for (const span of spans) {
        if (span.start < cursor) continue;
        const replacement = this.replacements.get(span.value)!;
        this.total++;
        this.counts[replacement.category] = (this.counts[replacement.category] ?? 0) + 1;
        output += text.slice(cursor, span.start) + replacement.placeholder;
        cursor = span.end;
      }
      return output + text.slice(cursor);
    }) as T;
  }
}
