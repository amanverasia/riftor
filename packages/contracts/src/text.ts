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
