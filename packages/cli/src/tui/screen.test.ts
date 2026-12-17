import { describe, expect, test } from "bun:test";
import { renderDiff, Screen, styleOf } from "./screen.ts";

const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

/** The output without its framing, to look at what is drawn. */
function body(out: string): string {
  expect(out.startsWith(SYNC_START)).toBe(true);
  expect(out.endsWith(`\x1b[0m${SYNC_END}`)).toBe(true);
  return out.slice(SYNC_START.length, -(`\x1b[0m${SYNC_END}`.length));
}

describe("Screen", () => {
  test("draws text, clipped at the edge, and returns the next column", () => {
    const screen = new Screen(8, 2);
    expect(screen.put(1, 0, "hello")).toBe(6);
    expect(screen.put(5, 1, "clipped")).toBe(8);
    expect(screen.put(0, 5, "off screen")).toBe(0);
    expect(screen.put(-2, 1, "abcd")).toBe(2);
    expect(screen.lines()).toEqual([" hello  ", "cd   cli"]);
  });

  test("wide characters take two cells, and one that doesn't fit at the edge becomes a space", () => {
    const screen = new Screen(5, 1);
    screen.put(0, 0, "日本語");
    expect(screen.text()).toBe("日本 ");
    expect(screen.chars[1]).toBe("");
  });

  test("overwriting half of a wide character blanks the other half", () => {
    const screen = new Screen(4, 1);
    screen.put(0, 0, "日本");
    screen.put(1, 0, "x");
    expect(screen.text()).toBe(" x本");
    screen.put(2, 0, "y");
    expect(screen.text()).toBe(" xy ");
  });

  test("never lets a control character reach the terminal", () => {
    const screen = new Screen(6, 1);
    screen.put(0, 0, "a\x1b[2Jb‮");
    expect(screen.text()).toBe("a�[2Jb");
  });

  test("fill paints a rectangle in one style", () => {
    const screen = new Screen(4, 3);
    screen.fill(1, 1, 10, 10, "#", { fg: "red" });
    expect(screen.lines()).toEqual(["    ", " ###", " ###"]);
    expect(styleOf(screen.styles[5] ?? -1)).toEqual({ fg: "red" });
    expect(styleOf(-1)).toEqual({});
  });
});

describe("renderDiff", () => {
  test("the first frame clears the screen and draws every row", () => {
    const next = new Screen(3, 2);
    next.put(0, 0, "ab", { bold: true });
    const out = body(renderDiff(null, next));
    expect(out.startsWith("\x1b[0m\x1b[2J")).toBe(true);
    expect(out).toContain("\x1b[1;1H\x1b[0;1mab\x1b[0m ");
    expect(out).toContain("\x1b[2;1H");
  });

  test("an unchanged screen needs no output", () => {
    const a = new Screen(4, 2);
    a.put(0, 0, "same");
    const b = new Screen(4, 2);
    b.put(0, 0, "same");
    expect(renderDiff(a, b)).toBe("");
  });

  test("only changed cells are sent, each run with one cursor move", () => {
    const a = new Screen(10, 2);
    a.put(0, 0, "status ok");
    const b = new Screen(10, 2);
    b.put(0, 0, "status no", { fg: "red" });
    const out = body(renderDiff(a, b));
    expect(out).not.toContain("\x1b[2J");
    // The style changed everywhere, so the whole run is sent once.
    expect(out).toBe("\x1b[1;1H\x1b[0;31mstatus no");

    const c = new Screen(10, 2);
    c.put(0, 0, "status no", { fg: "red" });
    c.put(4, 1, "x");
    expect(body(renderDiff(b, c))).toBe("\x1b[2;5H\x1b[0mx");
  });

  test("a wide character is redrawn whole when either half changes", () => {
    const a = new Screen(4, 1);
    a.put(0, 0, "a日");
    const b = new Screen(4, 1);
    b.put(0, 0, "a本");
    expect(body(renderDiff(a, b))).toBe("\x1b[1;2H\x1b[0m本");
  });

  test("a resized screen is drawn from scratch", () => {
    const a = new Screen(4, 1);
    const b = new Screen(5, 1);
    expect(renderDiff(a, b)).toContain("\x1b[2J");
  });
});
