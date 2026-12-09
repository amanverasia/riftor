import { describe, expect, test } from "bun:test";
import { buildCopyLinkUrl } from "./urlState.ts";

const BASE = "http://node.example.ts.net:4777";
const CURRENT = "synthetic-current-token-value";

describe("buildCopyLinkUrl", () => {
  test("never embeds the master token in a copied link", () => {
    expect(buildCopyLinkUrl(BASE, CURRENT, { isMaster: true, role: "admin" })).toBe(BASE);
  });

  test("never embeds an admin (scoped) token in a copied link", () => {
    expect(buildCopyLinkUrl(BASE, CURRENT, { isMaster: false, role: "admin" })).toBe(BASE);
  });

  test("omits the token when the principal is unknown or absent", () => {
    expect(buildCopyLinkUrl(BASE, CURRENT, null)).toBe(BASE);
    expect(buildCopyLinkUrl(BASE, CURRENT, undefined)).toBe(BASE);
  });

  test("keeps the pairing link for scoped operator/viewer tokens", () => {
    expect(buildCopyLinkUrl(BASE, CURRENT, { isMaster: false, role: "operator" })).toBe(
      `${BASE}/#token=${CURRENT}`,
    );
    expect(buildCopyLinkUrl(BASE, CURRENT, { isMaster: false, role: "viewer" })).toBe(
      `${BASE}/#token=${CURRENT}`,
    );
  });

  test("returns the bare base URL when there is no current token", () => {
    expect(buildCopyLinkUrl(BASE, null, { isMaster: false, role: "operator" })).toBe(BASE);
    expect(buildCopyLinkUrl(BASE, "  ", { isMaster: false, role: "operator" })).toBe(BASE);
  });
});
