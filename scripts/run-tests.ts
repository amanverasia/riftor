import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A late filesystem task can re-create a fixture after its test's finally block.
// Only remove this run's private tree, and only after the test process exits.
using scratch = mkdtempDisposableSync(join(tmpdir(), "riftor-tests-"));
const home = join(scratch.path, "home");
mkdirSync(home, { mode: 0o700 });
// Each file now pays cold startup costs, including in beforeAll/beforeEach.
const child = Bun.spawn([process.execPath, "test", "--isolate", "--timeout=15000", ...process.argv.slice(2)], {
  env: {
    ...process.env,
    TMPDIR: scratch.path,
    TMP: scratch.path,
    TEMP: scratch.path,
    // Child CLIs must not read or change the developer's personal settings.
    HOME: home,
    USERPROFILE: home,
    ZDOTDIR: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
  },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.once("SIGINT", () => child.kill("SIGINT"));
process.once("SIGTERM", () => child.kill("SIGTERM"));
process.exitCode = await child.exited;
