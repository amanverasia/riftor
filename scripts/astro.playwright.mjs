import { basename, join } from "node:path";

// Each npm project runs this against its own production build.
const cwd = process.cwd();
const port = basename(cwd) === "docs-site" ? 4323 : 4322;
const baseURL = `http://127.0.0.1:${port}`;

export default {
  testDir: join(cwd, "test"),
  testMatch: "**/*.browser.ts",
  outputDir: join(cwd, "test-results"),
  reporter: "list",
  use: { baseURL, colorScheme: "light", reducedMotion: "reduce" },
  webServer: {
    cwd,
    // Keep Astro in the foreground so Playwright owns startup and teardown.
    command: `astro preview --ignore-lock --host 127.0.0.1 --port ${port}`,
    url: baseURL,
  },
};
