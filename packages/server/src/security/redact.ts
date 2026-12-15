import { trimEndMatching } from "@riftor/contracts";

type Category = "BEARER" | "BASIC_AUTH" | "AUTH_TOKEN" | "COOKIE" | "JWT" | "API_KEY" | "PRIVATE_KEY" | "LOCAL_PATH" | "PASSWORD" | "SECRET";

interface Match {
  category: Category;
  value: string;
  /** Offset of `value` in the scanned text. */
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

/** Drop the full stop or comma after a value that ends a sentence. */
function trimPunctuation(value: string): string {
  return trimEndMatching(value, /[.,]/);
}

const COOKIE = String.raw`[\w.-]+\s*=\s*(?:"([^"]+)"|([^;\s'"]+))`;
const COOKIES_RE = new RegExp(String.raw`(?:^|;\s*)${COOKIE}`, "g");
const FIRST_COOKIE_RE = new RegExp(COOKIE, "gy");

/** The values in `name=value; name=value`, which starts at `offset` in the scanned text. */
function* cookieSecrets(cookies: string, offset: number, pattern = COOKIES_RE): Iterable<Match> {
  for (const match of cookies.matchAll(pattern)) {
    const raw = match[1] ?? match[2]!;
    const end = match.index + match[0].length - (match[1] === undefined ? 0 : 1);
    yield { category: "COOKIE", value: trimPunctuation(raw), index: offset + end - raw.length };
  }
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
  // Only the word right before the path matters, not the rest of a possibly very long line.
  const nearby = text.slice(Math.max(0, index - 64), index);
  const before = nearby.slice(nearby.lastIndexOf("\n") + 1);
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

/** Text up to the next `quote`, or all of it. */
function beforeQuote(text: string, quote: string): string {
  const end = text.indexOf(quote);
  return end < 0 ? text : text.slice(0, end);
}

/**
 * How often the same text is read again for a header inside the value of another one, as in
 * `authorization:x-api-key:…`. A line with thousands of headers would take quadratic time.
 */
const MAX_OVERLAPS = 10;

function* discoverHeaders(text: string): Iterable<Match> {
  let newline = -1;
  let lineEnd = -1;
  let cookieHeaders = 0;
  let valueEnd = -1;
  let nested = 0;
  for (const match of text.matchAll(
    /\b(authorization|proxy-authorization|x-api-key|x-auth-token|set-cookie|cookie)(["']?)\s*:[ \t]*/gi,
  )) {
    const [, name, keyQuote] = match;
    const from = match.index + match[0].length;
    if (from > newline) {
      newline = text.indexOf("\n", from);
      if (newline < 0) newline = text.length;
      lineEnd = newline;
      while (lineEnd > from && /\s/.test(text[lineEnd - 1]!)) lineEnd--;
      cookieHeaders = 0;
    }
    const line = text.slice(from, Math.max(from, lineEnd));
    const trimmed = line.trimStart();
    let start = from + line.length - trimmed.length;
    let value = trimmed;
    const previous = text[match.index - 1];
    if (keyQuote && trimmed.startsWith(keyQuote)) {
      value = beforeQuote(trimmed.slice(1), keyQuote);
      start++;
    } else if (!keyQuote && (previous === "'" || previous === '"')) {
      value = beforeQuote(trimmed, previous);
    }

    const field = name!.toLowerCase();
    if (field === "cookie" || field === "set-cookie") {
      // Without quotes, a Cookie header runs to the end of the line, so it includes the
      // cookies of later headers on that line, except the first one after each name.
      const firstOnly = field === "set-cookie" || (value.length === trimmed.length && ++cookieHeaders > MAX_OVERLAPS);
      yield* cookieSecrets(value, start, firstOnly ? FIRST_COOKIE_RE : COOKIES_RE);
      continue;
    }

    nested = match.index < valueEnd ? nested + 1 : 0;
    if (nested > MAX_OVERLAPS) continue;
    const words = /^(\S+)(?:\s+(\S+))?/.exec(value);
    if (!words) continue;
    const [both, first, second] = words;
    let category: Category = field === "x-api-key" ? "API_KEY" : "AUTH_TOKEN";
    let secret = first!;
    if (second && field.endsWith("authorization")) {
      category = authCategory(secret);
      start += both.length - second.length;
      secret = /^digest$/i.test(secret) ? value.slice(both.length - second.length).trimEnd() : second;
    }
    secret = trimPunctuation(secret);
    valueEnd = Math.max(valueEnd, start + secret.length);
    yield { category, value: secret, index: start };
  }
}

/**
 * Find secrets in `text`. A target writes part of this text, so no pattern may take more
 * than linear time: each one must either use up what it scans or only start where a
 * failed attempt can't have scanned already.
 */
function* discover(text: string): Iterable<Match> {
  yield* discoverHeaders(text);

  for (const match of text.matchAll(
    /(?:^|\s)(-b|--cookie|-u|--user)(?:\s+|=)(?:'([^']*)'|"([^"]*)"|([^\s]+))/gm,
  )) {
    const [whole, flag, quotedSingle, quotedDouble, bare] = match;
    const value = quotedSingle ?? quotedDouble ?? bare ?? "";
    const index = match.index + whole.length - value.length - (bare === undefined ? 1 : 0);
    if (flag === "-u" || flag === "--user") {
      if (value && !value.startsWith("-")) yield { category: "BASIC_AUTH", value, index };
    } else {
      yield* cookieSecrets(value, index);
    }
  }

  for (const match of text.matchAll(
    /(?<![a-z0-9][_-]?)(?:[a-z0-9]+[_-])*(api[_-]?key|token|password|passwd|pwd|passphrase|secret(?:[_-]?access)?(?:[_-]?key)?|session[_-]?id|account[_-]?key|shared[_-]?access[_-]?key|sig)["']?\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^&;\s,)"'`{}\[\]<>]+))/gi,
  )) {
    const [, name, doubleQuoted, singleQuoted, bare] = match;
    const field = name!.toLowerCase();
    const value = doubleQuoted ?? singleQuoted ?? trimPunctuation(bare!);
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
    const value = doubleQuoted ?? singleQuoted ?? trimPunctuation(bare!);
    if (!value) continue;
    const category = name === "Token" ? "AUTH_TOKEN" : name!.startsWith("Pass") ? "PASSWORD" : "API_KEY";
    yield { category, value, index: match.index + match[0].lastIndexOf(value) };
  }

  // Credentials embedded in URLs and connection strings: scheme://user:password@host.
  // The username may be empty (redis://:password@host, mongodb://:password@host).
  for (const match of text.matchAll(/[a-z0-9+.-]:\/\/[^\s\/:@"'<>]*:([^\s\/@"'<>]+)@/gi)) {
    const value = match[1]!;
    yield { category: "PASSWORD", value, index: match.index + match[0].length - 1 - value.length };
  }

  // Complete PEM/PGP blocks, or a truncated block with no END line (redact to the end).
  let blockEnd = 0;
  for (const match of text.matchAll(/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----/g)) {
    if (match.index < blockEnd) continue;
    const footer = `-----END ${match[1]}-----`;
    const footerStart = text.indexOf(footer, match.index);
    blockEnd = footerStart < 0 ? text.length : footerStart + footer.length;
    yield { category: "PRIVATE_KEY", value: text.slice(match.index, blockEnd), index: match.index };
  }

  // JWTs. Each run of token characters is scanned once, from its first `eyJ`.
  for (const match of text.matchAll(/(?<![\w-])(?=([\w-]*?)\b(eyJ[\w-]+))\1(\2\.[\w-]+\.(?:[\w-]+\b|(?=$|[\s"'])))/g)) {
    yield { category: "JWT", value: match[3]!, index: match.index + match[1]!.length };
  }

  for (const match of text.matchAll(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|sk-[A-Za-z0-9_-]{8,}|[spr]k_(?:test|live)_[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9-]{6,}|GOCSPX-[A-Za-z0-9_-]{6,}|whsec_[A-Za-z0-9]{6,}|npm_[A-Za-z0-9]{6,}|glpat[_-][A-Za-z0-9_-]{6,})\b|\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g)) {
    yield { category: "API_KEY", value: match[0], index: match.index };
  }

  for (const pattern of [
    /\bfile:\/\/[^\s"'<>()[\]{}`]+/gi,
    /(?<=["'])(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/)[^"'\r\n]+(?=["'])/g,
    /(?<![\w/])(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/))[^\s"'<>()[\]{}`]+/g,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const value = trimEndMatching(match[0], /[.,;]/);
      if (isLikelyLocalPath(value, text, match.index)) yield { category: "LOCAL_PATH", value, index: match.index };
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

/** A word, or any other single character. */
const TOKEN_RE = /\w+|\W/g;

/** Longer secrets, such as private keys, are compared as a whole after this many tokens. */
const MAX_TOKENS = 32;

interface SecretNode {
  next?: Map<string, SecretNode>;
  /** The secret that ends here. */
  value?: string;
  /** Secrets with more than `MAX_TOKENS` tokens that start like this. */
  long?: string[];
}

/**
 * Finds known secrets anywhere in a text. A secret only counts if it starts and ends at a
 * word boundary, so the text can be looked up word by word, however many secrets there are.
 * A single regex with all of them gets slow, and then too large to compile.
 */
class SecretFinder {
  private readonly root: SecretNode = {};

  add(secret: string): void {
    let node = this.root;
    let depth = 0;
    for (const [token] of secret.matchAll(TOKEN_RE)) {
      if (depth++ === MAX_TOKENS) {
        (node.long ??= []).push(secret);
        return;
      }
      node.next ??= new Map();
      let next = node.next.get(token);
      if (!next) node.next.set(token, (next = {}));
      node = next;
    }
    node.value = secret;
  }

  *find(text: string): Iterable<Span> {
    if (!this.root.next) return;
    const tokens = text.match(TOKEN_RE) ?? [];
    let start = 0;
    let index = 0;
    while (index < tokens.length) {
      const value = this.longestAt(text, start, tokens, index);
      const end = start + (value ?? tokens[index]!).length;
      if (value !== undefined) yield { start, end, value };
      while (start < end) start += tokens[index++]!.length;
    }
  }

  private longestAt(text: string, start: number, tokens: string[], index: number): string | undefined {
    let longest: string | undefined;
    let node: SecretNode | undefined = this.root;
    for (let i = index; i < tokens.length; i++) {
      node = node.next?.get(tokens[i]!);
      if (!node) break;
      longest = node.value ?? longest;
      for (const secret of node.long ?? []) {
        if (secret.length <= (longest?.length ?? 0) || !text.startsWith(secret, start)) continue;
        const splitsWord = /\w/.test(secret.at(-1)!) && /\w/.test(text[start + secret.length] ?? "");
        if (!splitsWord) longest = secret;
      }
    }
    return longest;
  }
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
    const secrets = new SecretFinder();
    for (const [value, { weak }] of this.replacements) if (!weak) secrets.add(value);

    return walkStrings(data, (text, sensitive) => {
      if (sensitive && isKeyedSecret(text)) {
        const replacement = this.replacements.get(text)!;
        this.total++;
        this.counts[replacement.category] = (this.counts[replacement.category] ?? 0) + 1;
        return replacement.placeholder;
      }
      const spans = [...secrets.find(text)];
      for (const { value, index } of discover(text)) {
        if (this.replacements.get(value)?.weak) spans.push({ start: index, end: index + value.length, value });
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
