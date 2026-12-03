import { startRiftorServer } from "./index.ts";

const handle = await startRiftorServer();
console.log(`Riftor Control Plane listening on ${handle.url}`);
console.log(`Mission Control URL: ${handle.url}/#token=${handle.config.authToken}`);

process.on("SIGINT", () => {
  handle.stop();
  process.exit(0);
});

process.on("SIGTERM", () => {
  handle.stop();
  process.exit(0);
});
