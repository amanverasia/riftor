import { cells } from "./text.ts";

/**
 * The 16 colours of the terminal's own palette, so that the TUI follows the theme the
 * operator chose, light or dark.
 */
export type Color = "default" | "black" | "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "white" | "gray";

export interface Style {
  fg?: Color;
  bg?: Color;
  bold?: boolean;
  dim?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

const FG: Record<Color, number> = {
  default: 39,
  black: 30,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  white: 37,
  gray: 90,
};
const BG: Record<Color, number> = {
  default: 49,
  black: 40,
  red: 41,
  green: 42,
  yellow: 43,
  blue: 44,
  magenta: 45,
  cyan: 46,
  white: 47,
  gray: 100,
};

// Styles are numbered once for the whole process, so two screens can be compared cell by cell.
const styleIds = new Map<string, number>();
const styleCodes: string[] = [];
const styleList: Style[] = [];

function styleId(style: Style): number {
  const key = [
    style.fg ?? "",
    style.bg ?? "",
    style.bold ? "b" : "",
    style.dim ? "d" : "",
    style.underline ? "u" : "",
    style.inverse ? "i" : "",
  ].join("|");
  let id = styleIds.get(key);
  if (id === undefined) {
    const codes = [0];
    if (style.bold) codes.push(1);
    if (style.dim) codes.push(2);
    if (style.underline) codes.push(4);
    if (style.inverse) codes.push(7);
    if (style.fg) codes.push(FG[style.fg]);
    if (style.bg) codes.push(BG[style.bg]);
    id = styleCodes.length;
    styleCodes.push(`\x1b[${codes.join(";")}m`);
    styleList.push({ ...style });
    styleIds.set(key, id);
  }
  return id;
}

const PLAIN = styleId({});

/** The style a cell was drawn with. */
export function styleOf(id: number): Style {
  return styleList[id] ?? {};
}

// Defence in depth: callers clean text from the control plane, but no control character or
// change of reading direction may ever reach the terminal.
const UNSAFE = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** A cell that holds the second half of the wide character before it. */
const CONTINUATION = "";

/** What the terminal shows: one grapheme and one style per cell. */
export class Screen {
  readonly chars: string[];
  readonly styles: number[];

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.chars = new Array<string>(width * height).fill(" ");
    this.styles = new Array<number>(width * height).fill(PLAIN);
  }

  /** Draws `text` from column `x`, clipped at the edge. Returns the column after it. */
  put(x: number, y: number, text: string, style: Style = {}): number {
    if (y < 0 || y >= this.height || !text) return x;
    const id = styleId(style);
    let col = x;
    for (const [grapheme, width] of cells(text.replace(UNSAFE, "\ufffd"))) {
      if (col >= this.width) break;
      if (width === 0) continue;
      if (col < 0) {
        col += width;
        continue;
      }
      if (width === 2 && col + 1 >= this.width) {
        this.set(col, y, " ", id, 1);
        col += 1;
        break;
      }
      this.set(col, y, grapheme, id, width);
      col += width;
    }
    return col;
  }

  /** Fills a rectangle with one character. */
  fill(x: number, y: number, width: number, height: number, char = " ", style: Style = {}): void {
    const id = styleId(style);
    for (let row = Math.max(0, y); row < Math.min(this.height, y + height); row++) {
      for (let col = Math.max(0, x); col < Math.min(this.width, x + width); col++) {
        this.set(col, row, char, id, 1);
      }
    }
  }

  /** The screen as plain text, one string per row. */
  lines(): string[] {
    const rows: string[] = [];
    for (let y = 0; y < this.height; y++) {
      rows.push(this.chars.slice(y * this.width, (y + 1) * this.width).join(""));
    }
    return rows;
  }

  text(): string {
    return this.lines().join("\n");
  }

  private set(x: number, y: number, grapheme: string, id: number, width: number): void {
    const i = y * this.width + x;
    // Overwriting half of a wide character leaves the other half as a space.
    if (this.chars[i] === CONTINUATION && x > 0) this.chars[i - 1] = " ";
    if (x + 1 < this.width && this.chars[i + 1] === CONTINUATION) this.chars[i + 1] = " ";
    this.chars[i] = grapheme;
    this.styles[i] = id;
    if (width === 2) {
      if (x + 2 < this.width && this.chars[i + 2] === CONTINUATION) this.chars[i + 2] = " ";
      this.chars[i + 1] = CONTINUATION;
      this.styles[i + 1] = id;
    }
  }
}

function sameCell(a: Screen, b: Screen, i: number): boolean {
  return a.chars[i] === b.chars[i] && a.styles[i] === b.styles[i];
}

/**
 * The output that turns what the terminal shows (`prev`) into `next`: only the cells that
 * changed, so a streaming agent doesn't redraw the whole screen for every token.
 */
export function renderDiff(prev: Screen | null, next: Screen): string {
  const before = prev && prev.width === next.width && prev.height === next.height ? prev : null;
  let out = before ? "" : "\x1b[0m\x1b[2J";
  let current = -1;
  const { width } = next;
  for (let y = 0; y < next.height; y++) {
    let x = 0;
    while (x < width) {
      const i = y * width + x;
      if (before && sameCell(before, next, i)) {
        x++;
        continue;
      }
      // The second half of a wide character is drawn with its first half.
      if (next.chars[i] === CONTINUATION && x > 0) {
        if (before && sameCell(before, next, i - 1)) {
          x++;
          continue;
        }
        x--;
      }
      out += `\x1b[${y + 1};${x + 1}H`;
      while (x < width) {
        const j = y * width + x;
        if (before && sameCell(before, next, j) && next.chars[j] !== CONTINUATION) break;
        const char = next.chars[j] ?? " ";
        if (char === CONTINUATION) {
          x++;
          continue;
        }
        const style = next.styles[j] ?? PLAIN;
        if (style !== current) {
          out += styleCodes[style];
          current = style;
        }
        out += char;
        x += x + 1 < width && next.chars[j + 1] === CONTINUATION ? 2 : 1;
      }
    }
  }
  if (!out) return "";
  // Terminals that know synchronized output show the change at once, without tearing.
  return `\x1b[?2026h${out}\x1b[0m\x1b[?2026l`;
}
