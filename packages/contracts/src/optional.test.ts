import { expect, test } from "bun:test";
import { type Loose, omitUndefined } from "./optional.ts";

interface Receipt {
  id: string;
  title?: string;
  size?: number;
  note: string | null;
}

test("omitUndefined leaves out only what is undefined", () => {
  const receipt = omitUndefined<Receipt>({ id: "ev_1", title: undefined, size: 0, note: null });
  expect(Object.keys(receipt)).toEqual(["id", "size", "note"]);
  expect({ title: "default", ...receipt }.title).toBe("default");
});

test("only optional properties may be undefined", () => {
  const loose: Loose<Receipt> = { id: "ev_1", title: undefined, note: null };
  // @ts-expect-error A required property can't be undefined.
  const broken: Loose<Receipt> = { id: undefined, note: null };
  // @ts-expect-error An optional property of the record itself is either set or missing.
  const strict: Receipt = { id: "ev_1", title: undefined, note: null };
  expect([loose, broken, strict]).toHaveLength(3);
});
