import { expect, test } from "bun:test";
import { readAgentLines } from "./agentLines.ts";

/** Splits the bytes of `output` into chunks of `size`, and returns the lines with whether they are complete. */
async function lines(output: string, size: number, maxChars?: number): Promise<Array<[string, boolean]>> {
  const bytes = new TextEncoder().encode(output);
  const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));
  const found: Array<[string, boolean]> = [];
  await readAgentLines(new Blob(chunks).stream(), (line, isComplete) => found.push([line, isComplete]), maxChars);
  return found;
}

test.each([1, 3, 7, 1_000])("reads lines from chunks of %p bytes", async (size) => {
  expect(await lines('{"a":"é€😀"}\r\n\n  \n{"b":2}\n{"c":3}', size)).toEqual([
    ['{"a":"é€😀"}', true],
    ['{"b":2}', true],
    ['{"c":3}', true],
  ]);
});

test.each([3, 10_000])("of a line that is too long, only the beginning is left, in chunks of %p bytes", async (size) => {
  const long = `{"type":"agent_end","text":"${"x".repeat(3_000)}"}`;
  const found = await lines(`first\n${long}\nlast`, size, 2_000);
  expect(found.map(([line, isComplete]) => [line.slice(0, 19), line.length, isComplete])).toEqual([
    ["first", 5, true],
    ['{"type":"agent_end"', 1_000, false],
    ["last", 4, true],
  ]);
});
