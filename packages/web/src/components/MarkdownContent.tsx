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
    <div className="my-2 overflow-hidden rounded-lg border border-slate-800 bg-[#070a10]">
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-900/70 px-3 py-1 text-[10px] font-mono text-slate-400">
        <span>{lang || "text"}</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-300 hover:bg-slate-800"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-slate-200">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInline(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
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
          className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[12px] text-rose-200"
        >
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push(
        <strong key={idx++} className="font-semibold text-slate-50">
          {raw.slice(2, -2)}
        </strong>,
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
            className="text-sky-400 underline decoration-sky-500/40 hover:text-sky-300"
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

    // Markdown table block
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
        <div key={`${keyPrefix}-tbl-${i}`} className="my-2 overflow-x-auto rounded-lg border border-slate-800">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="bg-slate-900/80 text-slate-300">
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi} className="border-b border-slate-800 px-3 py-1.5 font-semibold">
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {rows.map((row, ri) => (
                <tr key={ri} className="hover:bg-slate-900/40">
                  {row.map((cell, ci) => (
                    <td key={ci} className="px-3 py-1.5 text-slate-300">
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
          ? "mt-3 mb-1.5 text-base font-bold text-slate-100"
          : level === 2
            ? "mt-3 mb-1 text-sm font-bold text-slate-100"
            : "mt-2 mb-1 text-xs font-bold uppercase tracking-wide text-slate-200";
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
        <ul key={`${keyPrefix}-ul-${i}`} className="my-1.5 list-disc space-y-1 pl-5 text-slate-200">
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
        <ol key={`${keyPrefix}-ol-${i}`} className="my-1.5 list-decimal space-y-1 pl-5 text-slate-200">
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
          className="my-1.5 border-l-2 border-rose-500/60 pl-3 text-slate-300 italic"
        >
          {renderInline(line.replace(/^\s*>\s?/, ""))}
        </blockquote>,
      );
      i++;
      continue;
    }

    out.push(
      <p key={`${keyPrefix}-p-${i}`} className="my-1 leading-relaxed">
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
    <div className="space-y-1 text-sm text-slate-200">
      {parts.map((part, idx) =>
        part.type === "code" ? (
          <CodeBlock key={idx} lang={part.lang || "text"} code={part.content} />
        ) : (
          <div key={idx}>{renderTextBlocks(part.content, `seg-${idx}`)}</div>
        ),
      )}
    </div>
  );
}
