import { describe, expect, test } from "bun:test";
import { KeyParser } from "./keys.ts";

function parse(...chunks: string[]) {
  const parser = new KeyParser();
  return chunks.flatMap((chunk) => parser.feed(chunk));
}

describe("KeyParser", () => {
  test("typed characters, including ones outside the basic plane", () => {
    expect(parse("aZ?é😀")).toEqual([
      { name: "a", text: "a" },
      { name: "Z", text: "Z" },
      { name: "?", text: "?" },
      { name: "é", text: "é" },
      { name: "😀", text: "😀" },
    ]);
  });

  test("control keys", () => {
    expect(parse("\r\n\t\x7f\b\x03\x15")).toEqual([
      { name: "enter" },
      { name: "enter" },
      { name: "tab" },
      { name: "backspace" },
      { name: "backspace" },
      { name: "c", ctrl: true },
      { name: "u", ctrl: true },
    ]);
  });

  test("arrows and the other named keys, in both encodings", () => {
    expect(parse("\x1b[A\x1b[B\x1bOC\x1bOD\x1b[H\x1b[F\x1b[1~\x1b[4~\x1b[5~\x1b[6~\x1b[3~\x1b[Z\x1bOP").map((k) => k.name)).toEqual([
      "up",
      "down",
      "right",
      "left",
      "home",
      "end",
      "home",
      "end",
      "pageup",
      "pagedown",
      "delete",
      "backtab",
      "f1",
    ]);
  });

  test("modifiers on named keys", () => {
    expect(parse("\x1b[1;5A", "\x1b[1;3B", "\x1b[1;2C", "\x1b[5;5~")).toEqual([
      { name: "up", ctrl: true },
      { name: "down", alt: true },
      { name: "right", shift: true },
      { name: "pageup", ctrl: true },
    ]);
  });

  test("alt with a key", () => {
    expect(parse("\x1bx", "\x1b\r", "\x1b😀")).toEqual([
      { name: "x", text: "x", alt: true },
      { name: "enter", alt: true },
      { name: "😀", text: "😀", alt: true },
    ]);
  });

  test("sequences split across reads", () => {
    const parser = new KeyParser();
    expect(parser.feed("\x1b")).toEqual([]);
    expect(parser.waiting).toBe(true);
    expect(parser.feed("[")).toEqual([]);
    expect(parser.feed("1;5")).toEqual([]);
    expect(parser.feed("Bq")).toEqual([{ name: "down", ctrl: true }, { name: "q", text: "q" }]);
    expect(parser.waiting).toBe(false);
    expect(parser.feed("\x1bO")).toEqual([]);
    expect(parser.feed("A")).toEqual([{ name: "up" }]);
  });

  test("a lone Escape shows up when nothing follows it", () => {
    const parser = new KeyParser();
    expect(parser.feed("\x1b")).toEqual([]);
    expect(parser.flush()).toEqual([{ name: "escape" }]);
    expect(parser.flush()).toEqual([]);
    expect(parser.feed("\x1b\x1b")).toEqual([{ name: "escape" }]);
    expect(parser.flush()).toEqual([{ name: "escape" }]);
  });

  test("unknown sequences are dropped without eating the keys after them", () => {
    expect(parse("\x1b[99X", "\x1b[?1;2c", "k")).toEqual([{ name: "k", text: "k" }]);
    expect(parse("\x1bOz", "j")).toEqual([{ name: "j", text: "j" }]);
  });

  test("bracketed paste arrives as one key, however it is split", () => {
    expect(parse("\x1b[200~line one\nline two\x1b[201~x")).toEqual([
      { name: "paste", text: "line one\nline two" },
      { name: "x", text: "x" },
    ]);
    const parser = new KeyParser();
    expect(parser.feed("\x1b[200~a\x1b[3")).toEqual([]);
    expect(parser.waiting).toBe(true);
    expect(parser.feed("1mb\x1b[20")).toEqual([]);
    expect(parser.feed("1~")).toEqual([{ name: "paste", text: "a\x1b[31mb" }]);
  });

  test("a paste whose end never comes is kept when the input goes quiet", () => {
    const parser = new KeyParser();
    expect(parser.feed("\x1b[200~partial text")).toEqual([]);
    expect(parser.pasting).toBe(true);
    expect(parser.flush()).toEqual([{ name: "paste", text: "partial text" }]);
    expect(parser.pasting).toBe(false);
  });

  test("a paste flushed early discards its remainder instead of parsing it as keys", () => {
    const parser = new KeyParser();
    // The first chunk of a slow paste, then the flush timer fires before the rest arrives.
    expect(parser.feed("\x1b[200~had")).toEqual([]);
    expect(parser.flush()).toEqual([{ name: "paste", text: "had" }]);
    // The remainder arrives in small, slow chunks: none of it may become a key press, so
    // it cannot answer an approval (a/h/d), cancel (c), stop (x then y) or quit (q).
    for (const chunk of ["a", "h", "d", "c", "x", "y", "q", "\r"]) {
      expect(parser.feed(chunk)).toEqual([]);
      expect(parser.flush()).toEqual([]);
    }
    // Only the end marker ends the discard; keys after it work again.
    expect(parser.feed("\x1b[201~j")).toEqual([{ name: "j", text: "j" }]);
    expect(parser.waiting).toBe(false);
  });

  test("a paste flushed with a split end marker still recognises the marker", () => {
    const parser = new KeyParser();
    expect(parser.feed("\x1b[200~partial\x1b[2")).toEqual([]);
    // The fragment that could start the end marker is not pasted text.
    expect(parser.flush()).toEqual([{ name: "paste", text: "partial" }]);
    expect(parser.feed("01~a")).toEqual([{ name: "a", text: "a" }]);
  });

  test("the discard after an early flush survives a split end marker", () => {
    const parser = new KeyParser();
    expect(parser.feed("\x1b[200~first")).toEqual([]);
    expect(parser.flush()).toEqual([{ name: "paste", text: "first" }]);
    expect(parser.feed("rest of the paste\x1b[20")).toEqual([]);
    expect(parser.feed("1~q")).toEqual([{ name: "q", text: "q" }]);
    expect(parser.waiting).toBe(false);
  });
});
