import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { apiFetch, bootstrapTokenFromUrl, saveAuthToken } from "./api.ts";

const TOKEN_KEY = "riftor.authToken";

class FakeStorage {
  private readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

interface InstalledWindow {
  storage: FakeStorage;
  confirmCalls: string[];
  replacedWith: string[];
}

const globals = globalThis as unknown as Record<string, unknown>;
const originals = {
  window: globals.window,
  localStorage: globals.localStorage,
  document: globals.document,
};

function installWindow(opts: {
  search?: string;
  hash?: string;
  stored?: string | null;
  confirm: (message: string) => boolean;
}): InstalledWindow {
  const storage = new FakeStorage();
  if (opts.stored != null) storage.setItem(TOKEN_KEY, opts.stored);
  const confirmCalls: string[] = [];
  const replacedWith: string[] = [];
  globals.window = {
    location: {
      search: opts.search ?? "",
      hash: opts.hash ?? "",
      pathname: "/",
    },
    history: {
      state: null,
      replaceState: (_state: unknown, _title: string, url: string) => {
        replacedWith.push(url);
      },
    },
    confirm: (message: string) => {
      confirmCalls.push(message);
      return opts.confirm(message);
    },
  };
  globals.localStorage = storage;
  globals.document = { title: "Riftor" };
  return { storage, confirmCalls, replacedWith };
}

afterEach(() => {
  for (const [key, value] of Object.entries(originals)) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
});

const confirmMustNotBeCalled = () => {
  throw new Error("window.confirm must not be called");
};

describe("bootstrapTokenFromUrl token-switch confirmation", () => {
  test("a late 401 cannot remove a newer sign-in", async () => {
    const env = installWindow({ stored: "fixture-previous", confirm: confirmMustNotBeCalled });
    const request = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
    try {
      const pending = apiFetch("/api/auth/me");
      saveAuthToken("fixture-current");
      await expect(pending).rejects.toMatchObject({ status: 401 });
      expect(env.storage.getItem(TOKEN_KEY)).toBe("fixture-current");
    } finally {
      request.mockRestore();
    }
  });

  test("removes every query and fragment token from history while preserving navigation", () => {
    const env = installWindow({
      search: "?tab=settings&token=fixture-query&lang=en&token=fixture-duplicate",
      hash: "#token=fixture-fragment&section=privacy",
      confirm: confirmMustNotBeCalled,
    });
    expect(bootstrapTokenFromUrl()).toBe("fixture-fragment");
    expect(env.replacedWith).toEqual(["/?tab=settings&lang=en#section=privacy"]);
  });

  test("removes a query-only token without losing an unrelated anchor", () => {
    const env = installWindow({
      search: "?token=fixture-query&tab=settings",
      hash: "#privacy",
      confirm: confirmMustNotBeCalled,
    });
    expect(bootstrapTokenFromUrl()).toBe("fixture-query");
    expect(env.replacedWith).toEqual(["/?tab=settings#privacy"]);
  });

  test("stores a URL token without prompting when nothing is stored yet", () => {
    const env = installWindow({ hash: "#token=fresh-token", confirm: confirmMustNotBeCalled });
    expect(bootstrapTokenFromUrl()).toBe("fresh-token");
    expect(env.storage.getItem(TOKEN_KEY)).toBe("fresh-token");
    expect(env.confirmCalls).toHaveLength(0);
    expect(env.replacedWith).toEqual(["/"]);
  });

  test("does not prompt when the URL token matches the stored token", () => {
    const env = installWindow({
      hash: "#token=same-token",
      stored: "same-token",
      confirm: confirmMustNotBeCalled,
    });
    expect(bootstrapTokenFromUrl()).toBe("same-token");
    expect(env.storage.getItem(TOKEN_KEY)).toBe("same-token");
    expect(env.confirmCalls).toHaveLength(0);
  });

  test("cancelling the switch keeps the stored token and strips the URL token", () => {
    const env = installWindow({
      search: "?eng=eng_1",
      hash: "#token=attacker-token",
      stored: "operator-token",
      confirm: () => false,
    });
    expect(bootstrapTokenFromUrl()).toBe("operator-token");
    expect(env.storage.getItem(TOKEN_KEY)).toBe("operator-token");
    expect(env.confirmCalls).toHaveLength(1);
    expect(env.confirmCalls[0]).toContain("different Riftor access token");
    // Token stripped from the URL; unrelated navigation params preserved.
    expect(env.replacedWith).toEqual(["/?eng=eng_1"]);
  });

  test("confirming the switch replaces the stored token", () => {
    const env = installWindow({
      hash: "#token=new-token",
      stored: "operator-token",
      confirm: () => true,
    });
    expect(bootstrapTokenFromUrl()).toBe("new-token");
    expect(env.storage.getItem(TOKEN_KEY)).toBe("new-token");
    expect(env.confirmCalls).toHaveLength(1);
    expect(env.replacedWith).toEqual(["/"]);
  });

  test("returns the stored token untouched when the URL carries no token", () => {
    const env = installWindow({
      search: "?eng=eng_1",
      stored: "operator-token",
      confirm: confirmMustNotBeCalled,
    });
    expect(bootstrapTokenFromUrl()).toBe("operator-token");
    expect(env.replacedWith).toHaveLength(0);
  });
});
