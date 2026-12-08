import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserStorageState } from "@riftor/contracts";
import { BrowserProfileStore } from "./browserProfiles.ts";

describe("BrowserProfileStore", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  test("enforces 0o700/0o600 permissions, metadata-only listing, traversal rejection, and engagement isolation", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "riftor-profiles-test-"));
    const store = new BrowserProfileStore(tmpDir);

    const stateA: BrowserStorageState = {
      cookies: [
        {
          name: "session_id",
          value: "SECRET_COOKIE_VALUE_DO_NOT_LEAK",
          domain: ".app.acme.test",
          path: "/",
          httpOnly: true,
          secure: true,
        },
        {
          name: "csrf",
          value: "SECRET_CSRF_VALUE",
          domain: "api.acme.test",
          path: "/",
        },
      ],
      origins: [
        {
          origin: "https://app.acme.test",
          localStorage: [{ name: "access_token", value: "SECRET_LOCALSTORAGE_JWT" }],
        },
      ],
    };

    const savedMeta = store.save("eng_alpha", "admin-user", stateA);
    expect(savedMeta.name).toBe("admin-user");
    expect(savedMeta.engagementId).toBe("eng_alpha");
    expect(savedMeta.cookieCount).toBe(2);
    expect(savedMeta.originCount).toBe(1);
    expect(savedMeta.domains).toEqual(["api.acme.test", "app.acme.test"]);
    expect(savedMeta.sizeBytes).toBeGreaterThan(20);

    const filePath = join(tmpDir, "browser-profiles", "eng_alpha", "admin-user.json");
    const engDir = join(tmpDir, "browser-profiles", "eng_alpha");
    expect(existsSync(filePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(engDir).mode & 0o777).toBe(0o700);
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }

    // Metadata listing MUST never expose raw cookie or localStorage values
    const listed = store.list("eng_alpha");
    expect(listed).toHaveLength(1);
    const listedJson = JSON.stringify(listed);
    expect(listedJson).not.toContain("SECRET_COOKIE_VALUE_DO_NOT_LEAK");
    expect(listedJson).not.toContain("SECRET_CSRF_VALUE");
    expect(listedJson).not.toContain("SECRET_LOCALSTORAGE_JWT");

    // Cross-engagement isolation
    expect(store.list("eng_beta")).toEqual([]);
    expect(store.load("eng_beta", "admin-user")).toBeNull();

    // Load round-trip
    expect(store.load("eng_alpha", "admin-user")).toEqual(stateA);

    // Path traversal & invalid names rejected
    for (const badName of ["../evil", "a/b", "a\\b", "..", ".hidden", "AdminUser", ""]) {
      expect(() => store.save("eng_alpha", badName, stateA)).toThrow();
      expect(() => store.load("eng_alpha", badName)).toThrow();
      expect(() => store.delete("eng_alpha", badName)).toThrow();
    }
    for (const badEng of ["../other", "eng/a", "eng\\a", "..", ""]) {
      expect(() => store.list(badEng)).toThrow();
      expect(() => store.load(badEng, "admin-user")).toThrow();
    }

    // Delete & deleteAllForEngagement
    expect(store.delete("eng_alpha", "admin-user")).toBe(true);
    expect(store.delete("eng_alpha", "admin-user")).toBe(false);
    expect(store.list("eng_alpha")).toEqual([]);

    store.save("eng_alpha", "user2", stateA);
    store.deleteAllForEngagement("eng_alpha");
    expect(store.list("eng_alpha")).toEqual([]);
    expect(existsSync(engDir)).toBe(false);
  });
});
