/**
 * Remove every trailing character that matches `char`, a pattern for one character.
 *
 * Use this instead of `text.replace(/[…]+$/, "")`. That regex starts over at every
 * character of a run that isn't at the end, so the time grows with the square of the
 * run's length, and a target decides how long the runs in its responses are.
 */
export function trimEndMatching(text: string, char: RegExp): string {
  let end = text.length;
  while (end > 0 && char.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/**
 * Text from elsewhere, with control characters and changes of the reading direction spelled
 * out, for example `\u001b`. They could otherwise hide or reorder a part of what someone reads
 * before they approve it, and in a terminal even fill the clipboard.
 */
export function visibleText(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(
    /(?![\n\t])[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
