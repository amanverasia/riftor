import { expect, test } from "bun:test";
import { trimEndMatching } from "./text.ts";

test("trimEndMatching removes only the trailing run", () => {
  expect(trimEndMatching("https://host.test///", /\//)).toBe("https://host.test");
  expect(trimEndMatching("a.,b.,", /[.,]/)).toBe("a.,b");
  expect(trimEndMatching("10.0.0.0/8 ;,\t", /[\s,;]/)).toBe("10.0.0.0/8");
  expect(trimEndMatching("unchanged", /[.,]/)).toBe("unchanged");
  expect(trimEndMatching("...", /\./)).toBe("");
  expect(trimEndMatching("", /\./)).toBe("");
});

test("a long run in the middle of the text costs nothing", () => {
  const text = `${".".repeat(1_000_000)}x`;
  const start = performance.now();
  expect(trimEndMatching(text, /\./)).toBe(text);
  expect(performance.now() - start).toBeLessThan(100);
});
