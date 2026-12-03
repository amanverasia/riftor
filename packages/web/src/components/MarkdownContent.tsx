import { useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    await navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="my-2 w-full max-w-full overflow-hidden rounded-lg border border-border bg-code-bg">
      <div className="flex items-center justify-between border-b border-border-soft bg-surface px-3 py-1 text-[10px] font-mono text-ink-muted">
        <span>{lang || "text"}</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-2 hover:bg-surface-hover"
        >
          {copied ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="max-w-full overflow-x-auto p-3 font-mono text-xs leading-relaxed text-ink">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInline(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const re =
    /(`[^`]+`|\*\*[^*]+\*\*|(?<![/\w*])\*(?!\s|\.)[^*\n]+?(?<!\s)\*(?![/\w*])|\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      tokens.push(text.slice(last, match.index));
    }
    const raw = match[0]!;
    if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push(
        <code
          key={idx++}
          className="break-words [overflow-wrap:anywhere] rounded border border-border-soft bg-code-bg px-1.5 py-0.5 font-mono text-[12px] text-accent-ink"
        >
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push(
        <strong key={idx++} className="font-semibold text-ink">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else if (raw.startsWith("*") && raw.endsWith("*") && !raw.startsWith("**")) {
      tokens.push(
        <em key={idx++} className="italic">
          {raw.slice(1, -1)}
        </em>,
      );
    } else if (raw.startsWith("[")) {
      const linkMatch = raw.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (linkMatch) {
        tokens.push(
          <a
            key={idx++}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-info underline decoration-info/40 hover:opacity-80"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        tokens.push(raw);
      }
    }
    last = match.index + raw.length;
  }

  if (last < text.length) {
    tokens.push(text.slice(last));
  }
  return tokens;
}

function renderTextBlocks(segment: string, keyPrefix: string): ReactNode[] {
  const lines = segment.split("\n");
  const out: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    if (
      line.trim().startsWith("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|/.test(lines[i + 1]!)
    ) {
      const headers = line
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        rows.push(
          lines[i]!
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((c) => c.trim()),
        );
        i++;
      }
      out.push(
        <div key={`${keyPrefix}-tbl-${i}`} className="my-2 w-full max-w-full overflow-x-auto rounded-lg border border-border">
          <table className="w-full min-w-0 border-collapse text-left text-xs">
            <thead className="bg-sidebar text-ink-2">
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi} className="border-b border-border px-3 py-1.5 align-top font-semibold">
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-soft">
              {rows.map((row, ri) => (
                <tr key={ri} className="hover:bg-surface-hover/50">
                  {row.map((cell, ci) => (
                    <td key={ci} className="break-words px-3 py-1.5 align-top text-ink">
                      {renderInline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const cls =
        level === 1
          ? "mt-3 mb-1.5 text-base font-bold text-ink"
          : level === 2
            ? "mt-3 mb-1 text-sm font-bold text-ink"
            : "mt-2 mb-1 text-xs font-bold uppercase tracking-wide text-ink-2";
      out.push(
        <div key={`${keyPrefix}-h-${i}`} className={cls}>
          {renderInline(headingMatch[2]!)}
        </div>,
      );
      i++;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      out.push(
        <ul key={`${keyPrefix}-ul-${i}`} className="my-1.5 list-disc space-y-1 pl-5 text-ink">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      out.push(
        <ol key={`${keyPrefix}-ol-${i}`} className="my-1.5 list-decimal space-y-1 pl-5 text-ink">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    if (line.trim().startsWith(">")) {
      out.push(
        <blockquote
          key={`${keyPrefix}-bq-${i}`}
          className="my-1.5 border-l-2 border-accent pl-3 text-ink-2 italic"
        >
          {renderInline(line.replace(/^\s*>\s?/, ""))}
        </blockquote>,
      );
      i++;
      continue;
    }

    out.push(
      <p key={`${keyPrefix}-p-${i}`} className="my-1 leading-relaxed text-ink">
        {renderInline(line)}
      </p>,
    );
    i++;
  }
  return out;
}

export function MarkdownContent({ text }: { text: string }) {
  const parts: Array<{ type: "text" | "code"; lang?: string; content: string }> = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > last) {
      parts.push({ type: "text", content: text.slice(last, match.index) });
    }
    parts.push({ type: "code", lang: match[1] || "text", content: match[2]!.replace(/\n$/, "") });
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    parts.push({ type: "text", content: text.slice(last) });
  }

  return (
    <div className="min-w-0 max-w-full space-y-1 text-sm text-ink [overflow-wrap:anywhere]">
      {parts.map((part, idx) =>
        part.type === "code" ? (
          <CodeBlock key={idx} lang={part.lang || "text"} code={part.content} />
        ) : (
          <div key={idx} className="min-w-0 max-w-full">
            {renderTextBlocks(part.content, `seg-${idx}`)}
          </div>
        ),
      )}
    </div>
  );
}
