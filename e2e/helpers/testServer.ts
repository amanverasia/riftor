import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const READY_PREFIX = "RIFTOR_E2E_READY:";
const STARTUP_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 3_000;

export interface TestServerHandle {
  url: string;
  port: number;
  dataDir: string;
  engagementId: string;
  engagementName: string;
  masterToken: string;
  operatorToken: string;
  viewerToken: string;
  findingIds: {
    idor: string;
    headers: string;
    jwt: string;
    verbose: string;
  };
  stop: () => Promise<void>;
}

type ReadyPayload = Omit<TestServerHandle, "stop">;

export async function startTestServer(): Promise<TestServerHandle> {
  const thisFile = fileURLToPath(import.meta.url);
  const repoRoot = resolve(dirname(thisFile), "../..");
  const webDistPath = join(repoRoot, "packages/web/dist");

  if (!existsSync(join(webDistPath, "index.html"))) {
    throw new Error(
      `Built web UI not found at ${webDistPath}/index.html. Run "bun run build" before executing E2E tests.`,
    );
  }

  const dataDir = mkdtempSync(join(tmpdir(), "riftor-e2e-"));
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.RIFTOR_DATA_DIR;
  delete childEnv.RIFTOR_DB_PATH;
  delete childEnv.RIFTOR_HOST;
  delete childEnv.RIFTOR_PORT;
  delete childEnv.RIFTOR_AUTH_TOKEN;
  delete childEnv.RIFTOR_TAILSCALE;
  childEnv.RIFTOR_E2E_SERVER_CHILD = "1";
  childEnv.RIFTOR_E2E_DATA_DIR = dataDir;
  childEnv.RIFTOR_WEB_DIST = webDistPath;

  const bunBin = process.env.BUN_BIN || "bun";
  const child = spawn(bunBin, [thisFile], {
    cwd: repoRoot,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Ignore EPIPE when the child exits before stdin closes.
  child.stdin.on("error", () => {});

  let childExited = false;
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once("exit", (code, signal) => {
      childExited = true;
      resolveExit({ code, signal });
    });
  });

  let stdoutBuffer = "";
  let stderrBuffer = "";

  const killChildAndCleanup = async () => {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (!childExited) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const exited = await Promise.race([
        exitPromise.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), STOP_TIMEOUT_MS)),
      ]);
      if (!exited && !childExited) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        await exitPromise;
      }
    } else {
      await exitPromise;
    }
    rmSync(dataDir, { recursive: true, force: true });
  };

  let ready: ReadyPayload;
  try {
    ready = await new Promise<ReadyPayload>((resolveReady, rejectReady) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        rejectReady(
          new Error(
            `Timed out waiting ${STARTUP_TIMEOUT_MS}ms for Riftor test server.\nStderr:\n${stderrBuffer}`,
          ),
        );
      }, STARTUP_TIMEOUT_MS);

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectReady(err);
      };

      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrBuffer += chunk.toString();
      });

      child.stdout.on("data", (chunk: Buffer | string) => {
        stdoutBuffer += chunk.toString();
        let newlineIdx = stdoutBuffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx).trim();
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          if (line.startsWith(READY_PREFIX)) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
              const parsed = JSON.parse(line.slice(READY_PREFIX.length)) as ReadyPayload;
              resolveReady(parsed);
            } catch (err) {
              rejectReady(
                new Error(
                  `Failed to parse server ready payload: ${err instanceof Error ? err.message : String(err)}\nLine: ${line}`,
                ),
              );
            }
            return;
          }
          newlineIdx = stdoutBuffer.indexOf("\n");
        }
      });

      child.once("error", (err) => {
        fail(new Error(`Failed to spawn Bun test server (${bunBin}): ${err.message}\nStderr:\n${stderrBuffer}`));
      });

      void exitPromise.then(({ code, signal }) => {
        fail(
          new Error(
            `Riftor test server exited before becoming ready (code=${code}, signal=${signal}).\nStderr:\n${stderrBuffer}`,
          ),
        );
      });
    });

    const healthRes = await fetch(`${ready.url}/api/health`);
    if (!healthRes.ok) {
      throw new Error(`Health check returned HTTP ${healthRes.status} for ${ready.url}/api/health`);
    }
  } catch (err) {
    await killChildAndCleanup();
    throw err;
  }

  let stopped = false;
  return {
    ...ready,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await killChildAndCleanup();
    },
  };
}

async function bootChildServer(): Promise<void> {
  const dataDir = process.env.RIFTOR_E2E_DATA_DIR;
  if (!dataDir) {
    throw new Error("RIFTOR_E2E_DATA_DIR is required for E2E server child process.");
  }

  const [{ startRiftorServer }, { seedSampleEngagement }] = await Promise.all([
    import("../../packages/server/src/index.ts"),
    import("../../packages/server/src/db/sampleEngagement.ts"),
  ]);

  const srv = await startRiftorServer({ dataDir, host: "127.0.0.1", port: 0 });

  let shuttingDown = false;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      srv.stop();
    } finally {
      process.exit(exitCode);
    }
  };

  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.stdin.resume();
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));

  const seeded = seedSampleEngagement(srv.stores);
  const operatorTok = srv.stores.tokens.createAccessToken({
    label: "E2E Operator",
    role: "operator",
    engagementId: seeded.engagement.id,
  });
  const viewerTok = srv.stores.tokens.createAccessToken({
    label: "E2E Viewer",
    role: "viewer",
    engagementId: seeded.engagement.id,
  });

  const idor = seeded.findings.find((f) => f.severity === "critical");
  const headers = seeded.findings.find((f) => f.severity === "high");
  const jwt = seeded.findings.find((f) => f.severity === "medium");
  const verbose = seeded.findings.find((f) => f.severity === "low");
  if (!idor || !headers || !jwt || !verbose) {
    throw new Error("Sample engagement did not create expected critical/high/medium/low findings.");
  }

  const payload: ReadyPayload = {
    url: srv.url,
    port: srv.port,
    dataDir,
    engagementId: seeded.engagement.id,
    engagementName: seeded.engagement.name,
    masterToken: srv.config.authToken,
    operatorToken: operatorTok.rawToken,
    viewerToken: viewerTok.rawToken,
    findingIds: {
      idor: idor.id,
      headers: headers.id,
      jwt: jwt.id,
      verbose: verbose.id,
    },
  };

  process.stdout.write(`${READY_PREFIX}${JSON.stringify(payload)}\n`);
}

if (process.env.RIFTOR_E2E_SERVER_CHILD === "1") {
  void bootChildServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
