import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const outdir = process.argv[2] ?? join(import.meta.dir, "dist");
await mkdir(outdir, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(import.meta.dir, "src/index.ts")],
  outdir,
  naming: "riftor-extension.mjs",
  target: "node",
  format: "esm",
  // Every session loads this file, and nodes receive it over the network.
  minify: true,
  sourcemap: "none",
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

console.log(`Built ${result.outputs.map((o) => o.path).join(", ")}`);
