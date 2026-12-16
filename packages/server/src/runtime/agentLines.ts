/** Longer lines aren't parsed. A single tool result can contain several images. */
export const MAX_LINE_CHARS = 16 * 1024 * 1024;

const HEAD_CHARS = 1_000;

/**
 * Splits the output of an agent into lines. Of a line that is too long, only the beginning is passed
 * on, which is enough to tell what it was.
 */
export async function readAgentLines(
  output: ReadableStream<Uint8Array>,
  onLine: (line: string, isComplete: boolean) => void,
  maxChars = MAX_LINE_CHARS,
): Promise<void> {
  const decoder = new TextDecoder();
  let parts: string[] = [];
  let length = 0;

  const add = (text: string) => {
    length += text.length;
    if (length <= maxChars) parts.push(text);
    else parts = [(parts.join("") + text).slice(0, HEAD_CHARS)];
  };
  const finishLine = () => {
    const line = parts.join("").trim();
    const isComplete = length <= maxChars;
    parts = [];
    length = 0;
    if (line) onLine(line, isComplete);
  };

  for await (const chunk of output) {
    const [rest = "", ...lines] = decoder.decode(chunk, { stream: true }).split("\n");
    add(rest);
    for (const line of lines) {
      finishLine();
      add(line);
    }
  }
  add(decoder.decode());
  finishLine();
}
