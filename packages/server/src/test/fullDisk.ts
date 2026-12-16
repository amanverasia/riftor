import { Database } from "bun:sqlite";

/** The error that SQLite reports if nothing can be saved because the disk is full. */
export function fullDiskError(): Error {
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA max_page_count = 1; CREATE TABLE example (id)");
    throw new Error("There was space after all");
  } catch (error) {
    return error as Error;
  } finally {
    db.close();
  }
}
