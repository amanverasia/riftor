import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
let target: string | undefined;
let outDir = "dist/release";
let skipDeps = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--target" && args[i + 1]) {
    target = args[++i];
  } else if (arg.startsWith("--target=")) {
    target = arg.slice("--target=".length);
  } else if (arg === "--out" && args[i + 1]) {
    outDir = args[++i]!;
  } else if (arg.startsWith("--out=")) {
    outDir = arg.slice("--out=".length);
  } else if (arg === "--skip-deps") {
    skipDeps = true;
  }
}

const repoRoot = resolve(import.meta.dir, "..");
const resolvedOut = resolve(repoRoot, outDir);

function runOrThrow(cmd: string[], cwd = repoRoot) {
  const res = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (res.exitCode !== 0) {
    throw new Error(`Command failed (${res.exitCode}): ${cmd.join(" ")}`);
  }
}

if (!skipDeps) {
  runOrThrow(["bun", "run", "--cwd", "packages/extension", "build"]);
  runOrThrow(["bun", "run", "--cwd", "packages/web", "build"]);
}

const extSrc = join(repoRoot, "packages/extension/dist/riftor-extension.mjs");
const webSrc = join(repoRoot, "packages/web/dist");
if (!existsSync(extSrc)) throw new Error(`Missing built extension bundle: ${extSrc}`);
if (!existsSync(webSrc)) throw new Error(`Missing built web dist: ${webSrc}`);

mkdirSync(resolvedOut, { recursive: true });

const binaryName = target?.includes("windows") ? "riftor.exe" : "riftor";
const binaryPath = join(resolvedOut, binaryName);
const compileArgs = [
  "bun",
  "build",
  join(repoRoot, "packages/cli/src/index.ts"),
  "--compile",
  "--minify",
  // Starts about three times as fast. Bun's default format for bytecode writes this
  // machine's paths into `import.meta.dir`, so the binary would look for its source here.
  "--bytecode",
  "--format=esm",
  // Without it, errors in the server log can't say which route failed.
  "--sourcemap",
  ...(target ? ["--target", target] : []),
  "--outfile",
  binaryPath,
];

runOrThrow(compileArgs);
// The binary contains the source map. This copy would only make the download bigger.
rmSync(`${binaryPath}.map`, { force: true });

const extOut = join(resolvedOut, "riftor-extension.mjs");
const webOut = join(resolvedOut, "web-dist");
cpSync(extSrc, extOut);
rmSync(webOut, { recursive: true, force: true });
cpSync(webSrc, webOut, { recursive: true });
cpSync(join(repoRoot, "LICENSE"), join(resolvedOut, "LICENSE"));

if (!existsSync(binaryPath) || !existsSync(extOut) || !existsSync(join(webOut, "index.html"))) {
  throw new Error(`Incomplete release bundle in ${resolvedOut}`);
}

console.log(`Built Riftor standalone bundle in ${resolvedOut}`);
console.log(`  Binary:    ${binaryPath}`);
console.log(`  Extension: ${extOut}`);
console.log(`  Web UI:    ${webOut}`);
