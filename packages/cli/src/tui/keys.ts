/**
 * One key press. `name` is the character for printable keys ("a", "A", "?", "é"), and a
 * word for the others: "enter", "escape", "tab", "backtab", "backspace", "delete", "up",
 * "down", "left", "right", "home", "end", "pageup", "pagedown", "insert", "f1"–"f4", or
 * "paste" for pasted text.
 */
export interface Key {
  name: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  /** The pasted text, or the character a printable key types. */
  text?: string;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const CSI_FINAL: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "backtab" };
const CSI_TILDE: Record<string, string> = {
  "1": "home",
  "2": "insert",
  "3": "delete",
  "4": "end",
  "5": "pageup",
  "6": "pagedown",
  "7": "home",
  "8": "end",
};
const SS3: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};

/** Applies the modifier parameter of a CSI sequence, e.g. `5` in `ESC [1;5A` for Ctrl. */
function withModifiers(key: Key, param: string | undefined): Key {
  const bits = Number(param) - 1;
  if (!Number.isInteger(bits) || bits <= 0) return key;
  if (bits & 1) key.shift = true;
  if (bits & 2) key.alt = true;
  if (bits & 4) key.ctrl = true;
  return key;
}

/** Where a paste-end marker split across reads could start in `data`, or its end. */
function splitMarkerStart(data: string, from: number): number {
  for (let k = Math.max(from, data.length - PASTE_END.length + 1); k < data.length; k++) {
    if (PASTE_END.startsWith(data.slice(k))) return k;
  }
  return data.length;
}

/** Turns what the terminal sends in raw mode into key presses. */
export class KeyParser {
  /** The start of an escape sequence whose end hasn't arrived yet. */
  private pending = "";
  /** Text pasted so far, while a bracketed paste is open. */
  private paste: string | null = null;
  /**
   * A paste was flushed before its end marker arrived. Everything up to the end marker is
   * still paste, however late it comes, so it is dropped rather than parsed as key presses:
   * pasted text must never answer an approval or stop a session.
   */
  private discarding = false;

  feed(chunk: string): Key[] {
    const data = this.pending + chunk;
    this.pending = "";
    const keys: Key[] = [];
    let i = 0;
    while (i < data.length) {
      if (this.discarding) {
        const end = data.indexOf(PASTE_END, i);
        if (end < 0) {
          // Keep a possible start of the end marker, split across reads; drop the rest.
          this.pending = data.slice(splitMarkerStart(data, i));
          return keys;
        }
        this.discarding = false;
        i = end + PASTE_END.length;
        continue;
      }
      if (this.paste !== null) {
        const end = data.indexOf(PASTE_END, i);
        if (end < 0) {
          // The end marker may be split across reads: keep a possible start of it.
          const keep = splitMarkerStart(data, i);
          this.paste += data.slice(i, keep);
          this.pending = data.slice(keep);
          return keys;
        }
        keys.push({ name: "paste", text: this.paste + data.slice(i, end) });
        this.paste = null;
        i = end + PASTE_END.length;
        continue;
      }

      const char = data[i] ?? "";
      if (char === "\x1b") {
        const consumed = this.escape(data, i, keys);
        if (consumed < 0) {
          this.pending = data.slice(i);
          return keys;
        }
        i += consumed;
        continue;
      }

      const code = char.charCodeAt(0);
      if (char === "\r" || char === "\n") keys.push({ name: "enter" });
      else if (char === "\t") keys.push({ name: "tab" });
      else if (char === "\x7f" || char === "\b") keys.push({ name: "backspace" });
      else if (code >= 1 && code <= 26) keys.push({ name: String.fromCharCode(code + 96), ctrl: true });
      else if (code >= 0x20) {
        const typed = String.fromCodePoint(data.codePointAt(i) ?? code);
        keys.push({ name: typed, text: typed });
        i += typed.length;
        continue;
      }
      i++;
    }
    return keys;
  }

  /** Whether the input ends in a sequence that may still be completed. */
  get waiting(): boolean {
    return this.pending !== "" || this.paste !== null || this.discarding;
  }

  /** Whether a bracketed paste is open. It waits far longer than an escape sequence. */
  get pasting(): boolean {
    return this.paste !== null;
  }

  /**
   * A lone Escape arrives without anything after it. Call when no more input follows soon.
   * An open paste flushed this way is delivered as paste, and the rest of it — up to its end
   * marker, whenever that arrives — is discarded, never parsed as key presses.
   */
  flush(): Key[] {
    if (this.discarding) return [];
    if (this.paste !== null) {
      // A pending fragment that could start the end marker stays pending, so the marker is
      // still recognised when its remainder arrives; anything else is pasted text.
      const markerFragment = this.pending !== "" && PASTE_END.startsWith(this.pending);
      const text = markerFragment ? this.paste : this.paste + this.pending;
      if (!markerFragment) this.pending = "";
      this.paste = null;
      this.discarding = true;
      return [{ name: "paste", text }];
    }
    const pending = this.pending;
    this.pending = "";
    if (!pending) return [];
    return [{ name: "escape" }, ...this.feed(pending.slice(1))];
  }

  /** Parses the sequence at `data[i]`, an Escape. Returns how much it used, or -1 if it's incomplete. */
  private escape(data: string, i: number, keys: Key[]): number {
    const next = data[i + 1];
    if (next === undefined) return -1;
    if (next === "[") {
      if (data.startsWith(PASTE_START, i)) {
        this.paste = "";
        return PASTE_START.length;
      }
      const match = /^\x1b\[([0-9;?<>]*)([@-~])/.exec(data.slice(i, i + 32));
      if (!match) {
        // Still waiting for the final character, or not a sequence we know.
        return /^\x1b\[[0-9;?<>]*$/.test(data.slice(i)) ? -1 : 2;
      }
      const [whole, params = "", final = ""] = match;
      const parts = params.split(";");
      if (final === "~") {
        const name = CSI_TILDE[parts[0] ?? ""];
        if (name) keys.push(withModifiers({ name }, parts[1]));
      } else {
        const name = CSI_FINAL[final];
        if (name) keys.push(withModifiers({ name }, parts[1]));
      }
      return whole.length;
    }
    if (next === "O") {
      const final = data[i + 2];
      if (final === undefined) return -1;
      const name = SS3[final];
      if (name) keys.push({ name });
      return 3;
    }
    if (next === "\x1b") {
      keys.push({ name: "escape" });
      return 1;
    }
    // Alt (or Meta) and a key. A character outside the basic plane is two code units.
    const size = (data.codePointAt(i + 1) ?? 0) > 0xffff ? 2 : 1;
    for (const key of this.feed(data.slice(i + 1, i + 1 + size))) keys.push({ ...key, alt: true });
    return 1 + size;
  }
}
