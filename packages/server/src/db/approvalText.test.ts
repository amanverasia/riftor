import { afterAll, beforeAll, expect, test } from "bun:test";
import { startRiftorServer, type RiftorServerHandle } from "../index.ts";
import { tempDirectory } from "../test/tempDirectory.ts";

const dir = tempDirectory("approval-text");
let srv: RiftorServerHandle;

beforeAll(async () => {
  srv = await startRiftorServer({ dataDir: dir.path, port: 0, host: "127.0.0.1" });
});

afterAll(() => {
  srv.stop();
  dir.remove();
});

test("an approval shows everything it contains, but answers the agent with its own words", () => {
  const { id: engagementId } = srv.stores.createEngagement({
    name: "Acme", scope: { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" },
  });
  const { id: sessionId } = srv.stores.createSessionRecord({
    engagementId, machineId: "mch_local", provider: "omp", role: "recon", title: "Recon", workdir: dir.path,
  });
  // U+202E shows what follows from right to left.
  const command = "rm -rf ~ #\u202e\u2066 skool wohs\u2069";
  const approval = srv.stores.createApproval({
    engagementId, sessionId, machineId: "mch_local", kind: "agent_select", title: command, message: `Run:\n${command}`,
    details: { command }, options: [command],
  });
  const visible = "rm -rf ~ #\\u202e\\u2066 skool wohs\\u2069";
  expect(approval).toMatchObject({ title: visible, message: `Run:\n${visible}`, details: { command }, options: [command] });
  expect(srv.stores.listApprovals("pending")[0]).toEqual(approval);
});
