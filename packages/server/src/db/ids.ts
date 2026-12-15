import { randomBytes } from "node:crypto";

/**
 * A new row id, such as `ev_3f9a1c0b7d2e`.
 *
 * Ids used to have 8 digits. With those, two of 20,000 assets get the same id in about
 * 1 of 20 engagements, and then the whole batch isn't saved. With 12 digits, that takes
 * millions of rows.
 */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}
