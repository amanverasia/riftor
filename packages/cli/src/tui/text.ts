import { visibleText } from "@riftor/contracts";

/** Graphemes, so that an emoji built from several code points counts once. */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
// East Asian wide and fullwidth characters, which terminals draw two columns wide.
const WIDE =
  /^[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f200}-\u{1f2ff}\u{20000}-\u{3fffd}]/u;
const EMOJI = /\p{Emoji_Presentation}|\ufe0f/u;
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\u200b-\u200f\u2060-\u2064\ufeff]+$/u;

/** Marks that terminals don't show, but that could hide or reorder text: spelled out instead. */
const INVISIBLE = /[\u061c\u200e\u200f\u{e0000}-\u{e007f}]/gu;

/** How many columns a terminal uses for one grapheme. */
export function graphemeWidth(grapheme: string): number {
  const code = grapheme.codePointAt(0) ?? 0;
  if (code < 0x7f) return code < 0x20 ? 0 : 1;
  if (ZERO_WIDTH.test(grapheme)) return 0;
  return EMOJI.test(grapheme) || WIDE.test(grapheme) ? 2 : 1;
}

/** Each grapheme of `text` with its width in columns. */
export function* cells(text: string): Generator<[string, number]> {
  if (PRINTABLE_ASCII.test(text)) {
    for (const char of text) yield [char, 1];
    return;
  }
  for (const { segment } of graphemes.segment(text)) yield [segment, graphemeWidth(segment)];
}

/** How many columns `text` takes, which isn't its length for wide characters and emoji. */
export function textWidth(text: string): number {
  if (PRINTABLE_ASCII.test(text)) return text.length;
  let width = 0;
  for (const [, w] of cells(text)) width += w;
  return width;
}

/** The longest start of `text` that fits into `width` columns. */
export function sliceWidth(text: string, width: number): string {
  let out = "";
  let used = 0;
  for (const [grapheme, w] of cells(text)) {
    if (used + w > width) break;
    out += grapheme;
    used += w;
  }
  return out;
}

/** `text`, shortened with an ellipsis if it doesn't fit into `width` columns. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (textWidth(text) <= width) return text;
  return `${sliceWidth(text, width - 1)}…`;
}

/** `text`, shortened or filled with spaces to exactly `width` columns. */
export function pad(text: string, width: number): string {
  const fitted = truncate(text, width);
  return fitted + " ".repeat(Math.max(0, width - textWidth(fitted)));
}

/** Like `pad`, but the spaces go in front. */
export function padStart(text: string, width: number): string {
  const fitted = truncate(text, width);
  return " ".repeat(Math.max(0, width - textWidth(fitted))) + fitted;
}

/** Breaks text into lines of at most `width` columns, at spaces where it can. */
export function wrap(text: string, width: number): string[] {
  if (width <= 0) return [];
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (textWidth(paragraph) <= width) {
      lines.push(paragraph);
      continue;
    }
    let line = "";
    let used = 0;
    const flush = () => {
      lines.push(line.trimEnd());
      line = "";
      used = 0;
    };
    for (const word of paragraph.split(/(\s+)/)) {
      if (!word) continue;
      const w = textWidth(word);
      if (used + w <= width) {
        line += word;
        used += w;
      } else if (/^\s+$/.test(word)) {
        flush();
      } else {
        if (used > 0) flush();
        if (w <= width) {
          line = word;
          used = w;
          continue;
        }
        for (const [grapheme, gw] of cells(word)) {
          if (used + gw > width) flush();
          line += grapheme;
          used += gw;
        }
      }
    }
    if (line) lines.push(line.trimEnd());
  }
  return lines;
}

/**
 * Text from the control plane, safe to draw. Targets and agents decide what most of it says,
 * so control characters and changes of the reading direction are spelled out, for example
 * `\u001b`. Tabs become spaces.
 */
export function clean(text: string): string {
  return visibleText(text.replace(/[\u2028\u2029]/g, "\n"))
    .replace(INVISIBLE, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`)
    .replaceAll("\t", "  ");
}

/** `clean`, on one line. A line break shows as `↵`. */
export function oneLine(text: string): string {
  return clean(text).trim().replace(/\s*\n\s*/g, " ↵ ");
}
