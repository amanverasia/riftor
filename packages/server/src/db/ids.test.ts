import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { tempDirectory } from "../test/tempDirectory.ts";
import { exportEngagementArchive, importEngagementArchive } from "./archive.ts";
import { openDatabase } from "./database.ts";
import { newId } from "./ids.ts";
import { seedSampleEngagement } from "./sampleEngagement.ts";
import { RiftorStores } from "./stores.ts";

describe("row ids", () => {
  const dir = tempDirectory("ids");
  let db: Database;
  let stores: RiftorStores;

  beforeAll(() => {
    db = openDatabase(join(dir.path, "riftor.db"));
    stores = new RiftorStores(db, dir.path);
  });

  afterAll(() => {
    db.close();
    dir.remove();
  });

  test("are long enough not to collide", () => {
    expect(newId("ev")).toMatch(/^ev_[0-9a-f]{12}$/);
    expect(new Set(Array.from({ length: 200_000 }, () => newId("ast"))).size).toBe(200_000);
  });

  test("have this format in every table, also after an import", () => {
    const { engagement } = seedSampleEngagement(stores);
    stores.addNote(engagement.id, "note");
    const session = stores.createSessionRecord({
      engagementId: engagement.id, machineId: "mch_local", provider: "omp", role: "recon", title: "Ids", workdir: dir.path,
    });
    stores.appendSessionMessage({ sessionId: session.id, role: "user", kind: "text", content: "message" });
    importEngagementArchive(stores, exportEngagementArchive(stores, engagement.id));

    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    const checked: string[] = [];
    for (const { name } of tables) {
      const columns = db.query(`PRAGMA table_info(${name})`).all() as Array<{ name: string; type: string }>;
      if (!columns.some((column) => column.name === "id" && column.type === "TEXT")) continue;
      const ids = (db.query(`SELECT id FROM ${name}`).all() as Array<{ id: string }>).map((row) => row.id);
      // This machine always has the same id.
      const short = ids.filter((id) => id !== "mch_local" && !/^[a-z]+_[0-9a-f]{12}$/.test(id));
      expect({ table: name, short }).toEqual({ table: name, short: [] });
      if (ids.length > 0) checked.push(name);
    }
    expect(checked).toEqual(expect.arrayContaining(["engagements", "assets", "evidence", "findings", "methodology_items", "notes", "sessions", "session_messages"]));
  });
});
