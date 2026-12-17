import { describe, expect, test } from "bun:test";
import { clean, oneLine, pad, padStart, sliceWidth, textWidth, truncate, wrap } from "./text.ts";

describe("textWidth", () => {
  test("counts terminal columns, not string length", () => {
    expect(textWidth("plain")).toBe(5);
    expect(textWidth("日本")).toBe(4);
    expect(textWidth("é")).toBe(1);
    expect(textWidth("👍🏽")).toBe(2);
    expect(textWidth("👨‍👩‍👧")).toBe(2);
    // Text presentation by default, emoji with the variation selector.
    expect(textWidth("☀")).toBe(1);
    expect(textWidth("☀️")).toBe(2);
    expect(textWidth("│─┐")).toBe(3);
    expect(textWidth("a​b")).toBe(2);
  });
});

describe("fitting text", () => {
  test("truncate shortens with an ellipsis, and never splits a wide character", () => {
    expect(truncate("hello world", 20)).toBe("hello world");
    expect(truncate("hello world", 5)).toBe("hell…");
    expect(truncate("日本語", 4)).toBe("日…");
    expect(truncate("anything", 0)).toBe("");
    expect(textWidth(truncate("👍👍👍", 5))).toBeLessThanOrEqual(5);
  });

  test("sliceWidth keeps the start that fits", () => {
    expect(sliceWidth("日本語", 5)).toBe("日本");
    expect(sliceWidth("abc", 10)).toBe("abc");
  });

  test("pad and padStart fill to an exact width", () => {
    expect(pad("ab", 4)).toBe("ab  ");
    expect(pad("abcdef", 4)).toBe("abc…");
    expect(padStart("ab", 4)).toBe("  ab");
    expect(textWidth(pad("日本語", 5))).toBe(5);
  });
});

describe("wrap", () => {
  test("breaks at spaces and keeps the line breaks it is given", () => {
    expect(wrap("the quick brown fox", 9)).toEqual(["the quick", "brown fox"]);
    expect(wrap("one\ntwo", 10)).toEqual(["one", "two"]);
    expect(wrap("", 10)).toEqual([""]);
    expect(wrap("anything", 0)).toEqual([]);
  });

  test("splits words longer than a line, by columns", () => {
    expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrap("日本語テキスト", 6)).toEqual(["日本語", "テキス", "ト"]);
    expect(wrap("see https://acme-shop.test/a/very/long/path now", 12)).toEqual([
      "see",
      "https://acme",
      "-shop.test/a",
      "/very/long/p",
      "ath now",
    ]);
  });
});

describe("clean", () => {
  test("spells out control characters and changes of reading direction", () => {
    expect(clean("a\x1b[31mred\x07")).toBe("a\\u001b[31mred\\u0007");
    expect(clean("abc‮def")).toBe("abc\\u202edef");
    expect(clean("x‏y")).toBe("x\\u{200f}y");
    expect(clean("tab\there")).toBe("tab  here");
    expect(clean("line\r\nnext last")).toBe("line\nnext\nlast");
  });

  test("oneLine joins lines with a visible mark", () => {
    expect(oneLine("  first\n\n  second  ")).toBe("first ↵ second");
    expect(oneLine("bell\x07")).toBe("bell\\u0007");
  });
});
