// Serve the repository's install.sh at https://riftor.dev/install.sh.
// The root install.sh stays the single source of truth; this copies it into
// public/ (gitignored) before every dev or build run.
import { copyFile, mkdir } from "node:fs/promises";

const source = new URL("../../install.sh", import.meta.url);
const target = new URL("../public/install.sh", import.meta.url);

await mkdir(new URL("../public/", import.meta.url), { recursive: true });
await copyFile(source, target);
console.log("synced install.sh -> public/install.sh");
