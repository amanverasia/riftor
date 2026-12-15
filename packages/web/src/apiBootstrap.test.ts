import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ApiError, apiFetch, bootstrapTokenFromUrl, buildWsUrl, onAuthLoss, saveAuthToken } from "./api.ts";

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

describe("apiFetch", () => {
  /** Answers one request, and returns what was sent. */
  async function exchange(response: Response, init?: RequestInit) {
    const request = spyOn(globalThis, "fetch").mockResolvedValue(response);
    try {
      const result = await apiFetch("/api/fixture", init).catch((error: unknown) => error);
      return { result, headers: request.mock.calls[0]![1]!.headers };
    } finally {
      request.mockRestore();
    }
  }

  test("sends the stored token and lets the caller add headers", async () => {
    installWindow({ stored: "fixture-token", confirm: confirmMustNotBeCalled });
    const { result, headers } = await exchange(Response.json({ value: 1 }), { headers: { "X-Fixture": "yes" } });
    expect(result).toEqual({ value: 1 });
    expect(headers).toEqual({ Authorization: "Bearer fixture-token", "Content-Type": "application/json", "X-Fixture": "yes" });
  });

  test("sends no Authorization header when signed out", async () => {
    installWindow({ confirm: confirmMustNotBeCalled });
    expect((await exchange(Response.json({}))).headers).toEqual({ "Content-Type": "application/json" });
  });

  test("a failure carries the server's message, its status and the rest of the answer", async () => {
    installWindow({ stored: "fixture-token", confirm: confirmMustNotBeCalled });
    const conflict = (await exchange(Response.json({ error: "Already resolved", retryable: false }, { status: 409 }))).result as ApiError;
    expect(conflict).toBeInstanceOf(ApiError);
    expect(conflict).toMatchObject({ message: "Already resolved", status: 409, data: { retryable: false } });
    const proxy = (await exchange(new Response("<html>", { status: 502 }))).result as ApiError;
    expect(proxy).toMatchObject({ message: "HTTP 502", status: 502, data: {} });
  });

  test("a rejected token is forgotten, but not because of a request that was cancelled", async () => {
    const env = installWindow({ stored: "fixture-token", confirm: confirmMustNotBeCalled });
    await exchange(new Response(null, { status: 401 }), { signal: AbortSignal.abort() });
    expect(env.storage.getItem(TOKEN_KEY)).toBe("fixture-token");
    expect((await exchange(new Response(null, { status: 403 }))).result).toMatchObject({ status: 403 });
    expect(env.storage.getItem(TOKEN_KEY)).toBe("fixture-token");
    expect((await exchange(new Response(null, { status: 401 }))).result).toMatchObject({ message: "UNAUTHORIZED", status: 401 });
    expect(env.storage.getItem(TOKEN_KEY)).toBeNull();
  });
});

describe("onAuthLoss", () => {
  function watch(stored: string) {
    const env = installWindow({ stored, confirm: confirmMustNotBeCalled });
    const page = new EventTarget();
    Object.assign(globals.window as object, {
      addEventListener: page.addEventListener.bind(page),
      removeEventListener: page.removeEventListener.bind(page),
    });
    const reasons: string[] = [];
    const stop = onAuthLoss((reason) => reasons.push(reason));
    /** What a browser sends to this tab after another one wrote to storage. */
    const storageEvent = (key: string | null, storageArea: unknown = env.storage) =>
      page.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea }));
    return { env, reasons, stop, storageEvent };
  }

  test("tells another tab's sign-out apart from a different sign-in", () => {
    const { env, reasons, storageEvent } = watch("fixture-mine");
    env.storage.setItem(TOKEN_KEY, "fixture-other");
    storageEvent(TOKEN_KEY);
    env.storage.removeItem(TOKEN_KEY);
    storageEvent(null);
    expect(reasons).toEqual(["changed", "rejected"]);
  });

  test("ignores other keys, other storage and a token that didn't change", () => {
    const { env, reasons, storageEvent } = watch("fixture-mine");
    storageEvent(TOKEN_KEY);
    env.storage.setItem(TOKEN_KEY, "fixture-other");
    storageEvent("riftor_theme");
    storageEvent(TOKEN_KEY, new FakeStorage());
    expect(reasons).toEqual([]);
  });

  test("says nothing after it was stopped", () => {
    const { env, reasons, stop, storageEvent } = watch("fixture-mine");
    stop();
    env.storage.removeItem(TOKEN_KEY);
    storageEvent(TOKEN_KEY);
    expect(reasons).toEqual([]);
  });
});

test("the live connection uses the page's host, and TLS when the page does", () => {
  installWindow({ stored: "fixture token&", confirm: confirmMustNotBeCalled });
  const at = (protocol: string, host: string) => {
    Object.assign((globals.window as { location: object }).location, { protocol, host });
    return buildWsUrl();
  };
  expect(at("http:", "127.0.0.1:4777")).toBe("ws://127.0.0.1:4777/ws?token=fixture%20token%26");
  expect(at("https:", "riftor.example.ts.net")).toBe("wss://riftor.example.ts.net/ws?token=fixture%20token%26");
  expect(buildWsUrl(null)).toBeNull();
});
