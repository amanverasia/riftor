type Category = "BEARER" | "BASIC_AUTH" | "AUTH_TOKEN" | "COOKIE" | "JWT" | "API_KEY" | "PRIVATE_KEY" | "LOCAL_PATH" | "PASSWORD";

interface Match {
  category: Category;
  value: string;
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

function* discover(text: string): Iterable<Match> {
  for (const match of text.matchAll(
    /\b(authorization|proxy-authorization|x-api-key|x-auth-token|set-cookie|cookie)(["']?)\s*:[ \t]*/gi,
  )) {
    const [, name, keyQuote] = match;
    const header = text.slice(match.index + match[0].length).split(/\r?\n/, 1)[0]!;
    const field = name!.toLowerCase();
    const previous = text[match.index - 1];
    const quotedFlag = !keyQuote && (previous === "'" || previous === '"') ? previous : undefined;
    const trimmed = header.trim();
    const value = keyQuote && trimmed.startsWith(keyQuote)
      ? trimmed.slice(1).split(keyQuote, 1)[0]!
      : quotedFlag ? trimmed.split(quotedFlag, 1)[0]! : trimmed;
    if (field === "cookie" || field === "set-cookie") {
      const values = cookieValues(value);
      for (const secret of field === "set-cookie" ? values.slice(0, 1) : values) {
        yield { category: "COOKIE", value: secret };
      }
      continue;
    }
    const [first, second] = value.split(/\s+/, 2);
    if (field === "authorization" || field === "proxy-authorization") {
      if (first && second) {
        const secret = /^digest$/i.test(first) ? value.slice(first.length).trim() : second;
        yield { category: authCategory(first), value: secret.replace(/[.,]+$/, "") };
      }
      else if (first) yield { category: "AUTH_TOKEN", value: first.replace(/[.,]+$/, "") };
    } else if (first) {
      yield { category: field === "x-api-key" ? "API_KEY" : "AUTH_TOKEN", value: first.replace(/[.,]+$/, "") };
    }
  }

  for (const [, flags, , quotedSingle, quotedDouble, bare] of text.matchAll(
    /(?:^|\s)(-b|--cookie|-u|--user)(?:\s+|=)('([^']*)'|"([^"]*)"|([^\s]+))/gm,
  )) {
    const value = quotedSingle ?? quotedDouble ?? bare ?? "";
    if (flags === "-u" || flags === "--user") {
      if (value && !value.startsWith("-")) yield { category: "BASIC_AUTH", value };
    } else {
      for (const secret of cookieValues(value)) yield { category: "COOKIE", value: secret };
    }
  }

  for (const [, name, doubleQuoted, singleQuoted, bare] of text.matchAll(
    /\b(api[_-]?key|(?:access[_-]?|auth[_-]?|refresh[_-]?)?token|password|passwd|client[_-]?secret|session[_-]?id)["']?\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^&;\s,)"'`{}\[\]<>]+))/gi,
  )) {
    const field = name!.toLowerCase();
    const value = doubleQuoted ?? singleQuoted ?? bare?.replace(/[.,]+$/, "");
    if (!value) continue;
    const category = field.startsWith("session") ? "COOKIE"
      : field.startsWith("api") ? "API_KEY"
      : field.endsWith("token") ? "AUTH_TOKEN"
      : "PASSWORD";
    yield { category, value };
  }

  const patterns: Array<[Category, RegExp]> = [
    ["PRIVATE_KEY", /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g],
    ["JWT", /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.(?:[A-Za-z0-9_-]+\b|(?=$|[\s"']))/g],
    ["API_KEY", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|sk-[A-Za-z0-9_-]{8,}|[spr]k_(?:test|live)_[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9-]{6,})\b/g],
    ["LOCAL_PATH", /(?<=["'])(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)[^"'\r\n]+(?=["'])/gi],
    ["LOCAL_PATH", /(?<![\w/])(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)[^\s"'<>()[\]{}`]+/gi],
  ];
  for (const [category, regex] of patterns) {
    for (const [value] of text.matchAll(regex)) {
      yield { category, value: category === "LOCAL_PATH" ? value.replace(/[.,;]+$/, "") : value };
    }
  }
}

function walkStrings(value: unknown, apply: (text: string) => string): unknown {
  if (typeof value === "string") return apply(value);
  if (Array.isArray(value)) return value.map((item) => walkStrings(item, apply));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walkStrings(item, apply)]));
  }
  return value;
}

export class ReportRedactor {
  private readonly replacements = new Map<string, { category: Category; placeholder: string }>();
  private readonly counters: Partial<Record<Category, number>> = {};
  private readonly counts: Partial<Record<Category, number>> = {};
  private total = 0;

  get summary() {
    return { totalReplacements: this.total, byCategory: { ...this.counts } };
  }

  redact<T>(data: T): T {
    walkStrings(data, (text) => {
      for (const { value, category } of discover(text)) {
        if (!value || this.replacements.has(value)) continue;
        const number = (this.counters[category] ?? 0) + 1;
        this.counters[category] = number;
        this.replacements.set(value, { category, placeholder: `[REDACTED_${category}_${number}]` });
      }
      return text;
    });
    if (this.replacements.size === 0) return data;

    const alternatives = [...this.replacements.keys()]
      .sort((left, right) => right.length - left.length)
      .map((value) => {
        const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const start = /^\w/.test(value) ? "(?<!\\w)" : "";
        const end = /\w$/.test(value) ? "(?!\\w)" : "";
        return start + escaped + end;
      });
    const secrets = new RegExp(alternatives.join("|"), "g");
    return walkStrings(data, (text) => text.replace(secrets, (secret) => {
      const replacement = this.replacements.get(secret)!;
      this.total++;
      this.counts[replacement.category] = (this.counts[replacement.category] ?? 0) + 1;
      return replacement.placeholder;
    })) as T;
  }
}
