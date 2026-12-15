import { expect, test } from "bun:test";
import {
  fields,
  flag,
  list,
  notNull,
  number,
  object,
  oneOf,
  orNull,
  port,
  positiveNumber,
  readBody,
  required,
  requiredText,
  text,
  textOrNumber,
} from "./requestBody.ts";

const read = (body: string, shape: Parameters<typeof readBody>[1]) =>
  readBody(new Request("http://localhost", { method: "POST", body }), shape);
const problem = (check: (value: unknown, name: string) => unknown, value: unknown): string | null => {
  try {
    check(value, "field");
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

test("returns the listed fields and leaves out unknown, missing and null ones", async () => {
  const shape = { title: requiredText, steps: list(text), budget: orNull(number), done: flag, note: text };
  const body = await read('{"title":"XSS","steps":["open"],"budget":null,"done":false,"note":null,"admin":true}', shape);
  expect(body).toEqual({ title: "XSS", steps: ["open"], budget: null, done: false });
  expect(Object.keys(body)).not.toContain("note");
});

test("an empty body counts as an empty object, but broken JSON and other values are refused", async () => {
  expect(await read("", { note: text })).toEqual({});
  expect(await read("  \n", { note: text })).toEqual({});
  for (const body of ['{"note": "x",}', "{", "note=x"]) {
    await expect(read(body, { note: text })).rejects.toThrow("The body is not valid JSON");
  }
  for (const body of ["[]", "null", '"text"', "5"]) {
    await expect(read(body, { note: text })).rejects.toThrow("The body must be a JSON object");
  }
});

test("each check accepts its own type and says what it expected otherwise", () => {
  const cases: Array<[check: (value: unknown, name: string) => unknown, good: unknown[], bad: unknown[], message: string]> = [
    [text, ["", "a"], [1, true, {}, ["a"], null], "field must be a string"],
    [textOrNumber, ["9.8", 9.8], [true, {}, ["9.8"]], "field must be a string"],
    [flag, [true, false], ["true", "false", 0, 1, null], "field must be true or false"],
    [number, [0, -1, 2.5], ["1", Number.NaN, Number.POSITIVE_INFINITY, null], "field must be a number"],
    [positiveNumber, [0.5, 24], [0, -1, "24", null], "field must be a positive number"],
    [port, [1, 22, 65_535], [0, 65_536, 22.5, "22"], "field must be a port number from 1 to 65535"],
    [object, [{}, { a: 1 }], [[], null, "{}"], "field must be a JSON object"],
    [oneOf(["low", "high"]), ["low", "high"], ["High", "", 1, null], "field must be one of: low, high"],
    [list(text), [[], ["a", ""]], ["a", {}, null], "field must be a list"],
    [requiredText, ["a"], ["", "  "], "field is required"],
  ];
  for (const [check, good, bad, message] of cases) {
    for (const value of good) expect(problem(check, value)).toBeNull();
    for (const value of bad) expect(problem(check, value)).toBe(message);
  }
  expect(textOrNumber(9.8, "cvss")).toBe("9.8");
});

test("names the exact place of a problem inside lists and objects", () => {
  const items = fields({ items: list(fields({ kind: required(oneOf(["ip"])), tags: list(text) })) });
  const at = (value: unknown) => problem((v) => items(v, ""), { items: value });
  expect(at([{ kind: "ip" }, { kind: "host" }])).toBe("items[1].kind must be one of: ip");
  expect(at([{ tags: [] }])).toBe("items[0].kind is required");
  expect(at([{ kind: "ip", tags: ["a", 1] }])).toBe("items[0].tags[1] must be a string");
  expect(at(["1.2.3.4"])).toBe("items[0] must be a JSON object");
});

test("a required field can't be null, and notNull refuses null instead of using the default", () => {
  const at = (shape: Parameters<typeof fields>[0], value: unknown) => problem((v) => fields(shape)(v, ""), value);
  expect(at({ mode: required(text) }, { mode: null })).toBe("mode is required");
  expect(at({ mode: required(text) }, { mode: "" })).toBeNull();
  expect(at({ hours: positiveNumber }, { hours: null })).toBeNull();
  expect(at({ hours: notNull(positiveNumber) }, { hours: null })).toBe("hours must be a positive number");
  expect(at({ hours: notNull(positiveNumber) }, {})).toBeNull();
});
