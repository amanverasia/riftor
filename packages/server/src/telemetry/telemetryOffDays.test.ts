import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TelemetryRollup } from "@riftor/contracts";
import { migrateSchema } from "../db/database.ts";
import { getTelemetryState, recordReportGenerated, setTelemetryState } from "./rollup.ts";
import { ROLLUP_RETRY_MS, TelemetrySender, buildTelemetryPreview, type TelemetryStores } from "./sender.ts";
import { resolveTelemetryStatus, telemetrySettingsPath, updateTelemetrySettings } from "./settings.ts";

const noon = (day: string) => new Date(`${day}T12:00:00.000Z`);

describe("days on which usage data was off", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  /** One report was generated on each day from December 5 to 8. Everything up to the 4th is already sent. */
  function setup() {
    const dataDir = mkdtempSync(join(tmpdir(), "riftor-telemetry-off-"));
    const db = new Database(":memory:");
    cleanups.push(() => {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    });
    migrateSchema(db);
    for (const day of ["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"]) {
      recordReportGenerated(db, "json", true, noon(day));
    }
    setTelemetryState(db, "rollup.lastSentDay", "2026-12-04");

    const sent: string[] = [];
    const clock = { now: noon("2026-12-08") };
    const options = {
      dataDir,
      stores: { listSessions: () => [], listMachines: () => [], db } as unknown as TelemetryStores,
      env: {} as Record<string, string>,
      release: true,
      now: () => clock.now,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        sent.push((JSON.parse(String(init.body)) as TelemetryRollup).day);
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    };
    // A new sender every time, as after a restart.
    const send = (overrides: Partial<typeof options> = {}) => new TelemetrySender({ ...options, ...overrides }).sendPendingRollups();
    const turn = (enabled: boolean, day: string) => updateTelemetrySettings(dataDir, { enabled }, noon(day));
    return { dataDir, db, sent, clock, options, send, turn };
  }

  test("stay unsent after the setting is turned on again", async () => {
    const { dataDir, clock, options, send, sent, turn } = setup();
    turn(false, "2026-12-05");
    expect(await send()).toBe(0);
    turn(true, "2026-12-06"); // No server has to run for this.
    updateTelemetrySettings(dataDir, { enabled: true, acknowledgeNotice: true }, clock.now);

    expect(buildTelemetryPreview(options)).toMatchObject({ rollupPending: true, rollup: { day: "2026-12-07" } });
    expect(await send()).toBe(1);
    expect(sent).toEqual(["2026-12-07"]);
    expect(buildTelemetryPreview(options).rollupPending).toBe(false);
  });

  test("include a day on which it was only off for a while", async () => {
    const { clock, options, send, sent, turn } = setup();
    turn(false, "2026-12-07");
    turn(true, "2026-12-07");
    expect(buildTelemetryPreview(options).rollupPending).toBe(false);
    expect(await send()).toBe(0);

    clock.now = noon("2026-12-09");
    expect(await send()).toBe(1);
    expect(sent).toEqual(["2026-12-08"]);
  });

  test("are left out if the setting changes while older days are being sent", async () => {
    const { send, sent, turn } = setup();
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push((JSON.parse(String(init.body)) as TelemetryRollup).day);
      turn(false, "2026-12-08");
      turn(true, "2026-12-08");
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    expect(await send({ fetchImpl })).toBe(1);
    expect(sent).toEqual(["2026-12-05"]);
  });

  for (const release of [true, false]) {
    test(`include those under an environment variable (${release ? "release" : "source"}), even without a tick`, async () => {
      const { clock, options, send, sent } = setup();
      clock.now = noon("2026-12-05");
      const optedOut = new TelemetrySender({ ...options, release, env: { DO_NOT_TRACK: "1" } });
      optedOut.start();
      optedOut.stop();

      // The variable is gone on the 6th, so the 7th is the first full day.
      clock.now = noon("2026-12-06");
      expect(buildTelemetryPreview(options).rollupPending).toBe(false);
      expect(await send()).toBe(0);
      clock.now = noon("2026-12-08");
      expect(await send()).toBe(1);
      expect(sent).toEqual(["2026-12-07"]);
      // The saved choice is still the operator's.
      expect(buildTelemetryPreview(options).status.enabled).toBe(true);
    });
  }

  test("include those with an unreadable settings file", async () => {
    const { dataDir, clock, send, sent } = setup();
    clock.now = noon("2026-12-05");
    resolveTelemetryStatus({ dataDir, now: clock.now }); // Creates the file.
    const path = telemetrySettingsPath(dataDir);
    const backup = readFileSync(path, "utf8");
    writeFileSync(path, "{bad json");
    expect(await send()).toBe(0);
    writeFileSync(path, backup);

    clock.now = noon("2026-12-06");
    expect(await send()).toBe(0);
    clock.now = noon("2026-12-08");
    expect(await send()).toBe(1);
    expect(sent).toEqual(["2026-12-07"]);
  });

  test("don't include days without a connection", async () => {
    const { clock, send, sent } = setup();
    const offline = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await send({ fetchImpl: offline })).toBe(0);
    clock.now = new Date(clock.now.getTime() + ROLLUP_RETRY_MS);
    expect(await send()).toBe(3);
    expect(sent).toEqual(["2026-12-05", "2026-12-06", "2026-12-07"]);
  });

  test("never appear as queued in the preview, which changes nothing", () => {
    const { dataDir, db, options, turn } = setup();
    db.exec("DELETE FROM telemetry_counters WHERE day = '2026-12-05'");
    // A quiet day is skipped, as the sender does.
    expect(buildTelemetryPreview(options)).toMatchObject({ rollupPending: true, rollup: { day: "2026-12-06" } });
    expect(getTelemetryState(db, "rollup.lastSentDay")).toBe("2026-12-04");
    expect(getTelemetryState(db, "rollup.lastAttemptAt")).toBeUndefined();
    expect(existsSync(telemetrySettingsPath(dataDir))).toBe(false);

    // With nothing in the queue, it still shows what a summary looks like.
    turn(false, "2026-12-08");
    const example = { rollupPending: false, rollup: { day: "2026-12-07", reportsGenerated: { json: { redacted: 1 } } } };
    expect(buildTelemetryPreview(options)).toMatchObject(example);
    turn(true, "2026-12-08");
    expect(buildTelemetryPreview(options)).toMatchObject(example);
  });
});
