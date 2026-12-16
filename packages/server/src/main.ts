import { join } from "node:path";
import { startRiftorServer } from "./index.ts";
import { masterTokenStartupLines, shouldShowSecretOnStdout } from "./security/tokenAuth.ts";
import { surviveUnexpectedErrors } from "./unexpectedErrors.ts";

const handle = await startRiftorServer();
surviveUnexpectedErrors();
console.log(`Riftor Control Plane listening on ${handle.url}`);
// The master token is printed only on a TTY; detached logs (CI, tmux
// scrollback, service journals) get bare URLs and a config-path hint instead.
for (const line of masterTokenStartupLines({
  urls: [{ label: "Mission Control URL: ", url: handle.url }],
  token: handle.config.authToken,
  showToken: shouldShowSecretOnStdout(process.stdout),
  configPath: join(handle.config.dataDir, "config.json"),
  hintLabel: "Master token: ",
})) {
  console.log(line);
}

process.on("SIGINT", () => {
  handle.stop();
  process.exit(0);
});

process.on("SIGTERM", () => {
  handle.stop();
  process.exit(0);
});
