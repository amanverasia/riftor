import { describe, expect, test } from "bun:test";
import { parseCliArgs } from "./args.ts";
import {
  NODE_JOIN_USAGE,
  readNodeTokenFromStdin,
  resolveNodeJoinToken,
} from "./nodeJoin.ts";

async function* chunks(...values: string[]): AsyncGenerator<string> {
  for (const value of values) yield value;
}

const stdinMustNotBeRead = async (): Promise<string> => {
  throw new Error("stdin must not be read");
};

describe("resolveNodeJoinToken", () => {
  test("uses the --token flag when no stdin/env source is given", async () => {
    await expect(
      resolveNodeJoinToken({
        flagToken: "rfn_flag-token",
        env: {},
        readStdin: stdinMustNotBeRead,
      }),
    ).resolves.toBe("rfn_flag-token");
  });

  test("RIFTOR_NODE_TOKEN env var wins over the flag", async () => {
    await expect(
      resolveNodeJoinToken({
        flagToken: "rfn_flag-token",
        env: { RIFTOR_NODE_TOKEN: "  rfn_env-token  " },
        readStdin: stdinMustNotBeRead,
      }),
    ).resolves.toBe("rfn_env-token");
  });

  test("--token-stdin wins over env and flag", async () => {
    await expect(
      resolveNodeJoinToken({
        flagToken: "rfn_flag-token",
        tokenStdin: true,
        env: { RIFTOR_NODE_TOKEN: "rfn_env-token" },
        readStdin: async () => "  rfn_stdin-token\n",
      }),
    ).resolves.toBe("rfn_stdin-token");
  });

  test("empty stdin falls through to the env var", async () => {
    await expect(
      resolveNodeJoinToken({
        flagToken: "rfn_flag-token",
        tokenStdin: true,
        env: { RIFTOR_NODE_TOKEN: "rfn_env-token" },
        readStdin: async () => "   \n",
      }),
    ).resolves.toBe("rfn_env-token");
  });

  test("whitespace-only env var falls through to the flag", async () => {
    await expect(
      resolveNodeJoinToken({
        flagToken: "rfn_flag-token",
        env: { RIFTOR_NODE_TOKEN: "   " },
        readStdin: stdinMustNotBeRead,
      }),
    ).resolves.toBe("rfn_flag-token");
  });

  test("missing token everywhere is a usage error naming stdin and env", async () => {
    await expect(
      resolveNodeJoinToken({ env: {}, readStdin: stdinMustNotBeRead }),
    ).rejects.toThrow(NODE_JOIN_USAGE);
    expect(NODE_JOIN_USAGE).toContain("--token-stdin");
    expect(NODE_JOIN_USAGE).toContain("RIFTOR_NODE_TOKEN");
    expect(NODE_JOIN_USAGE).toContain("--machine-id");
  });
});

describe("--token-stdin parsing", () => {
  test("is a boolean flag and never swallows the following URL", () => {
    const parsed = parseCliArgs(["--token-stdin", "http://127.0.0.1:4777", "--name", "office-kali"]);
    expect(parsed.flags["token-stdin"]).toBe(true);
    expect(parsed.positional).toEqual(["http://127.0.0.1:4777"]);
    expect(parsed.flags.name).toBe("office-kali");
  });
});

describe("readNodeTokenFromStdin", () => {
  test("returns the first non-empty line, trimmed, across chunks", async () => {
    await expect(readNodeTokenFromStdin(chunks("\n", "  rfn_par", "tial-token\nextra\n"))).resolves.toBe(
      "rfn_partial-token",
    );
  });

  test("returns a token with no trailing newline at EOF", async () => {
    await expect(readNodeTokenFromStdin(chunks("rfn_eof-token"))).resolves.toBe("rfn_eof-token");
  });

  test("returns empty string for empty stdin", async () => {
    await expect(readNodeTokenFromStdin(chunks())).resolves.toBe("");
    await expect(readNodeTokenFromStdin(chunks("\n\n"))).resolves.toBe("");
  });
});
