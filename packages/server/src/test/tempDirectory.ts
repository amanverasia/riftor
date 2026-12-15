import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Use `using` in a test, or call remove() in the suite's teardown after closing handles. */
export function tempDirectory(label: string) {
  return mkdtempDisposableSync(join(tmpdir(), `riftor-${label}-`));
}
