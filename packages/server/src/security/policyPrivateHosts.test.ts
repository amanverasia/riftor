import { describe, expect, test } from "bun:test";
import type { Scope } from "@riftor/contracts";
import { evaluateCommandPolicy } from "./policy.ts";

describe("evaluateCommandPolicy private hosts (#132)", () => {
  const flexibleScope: Scope = {
    target: "*.target.com",
    inScope: ["*.target.com"],
    outOfScope: ["admin.target.com"],
    mode: "flexible",
  };

  test("asks for operator approval on loopback/private/metadata literals in flexible mode (no loopback exemption)", () => {
    for (const cmd of [
      "curl -s http://127.0.0.1:8080/",
      "curl -s http://localhost:9876/",
      "curl -s http://169.254.169.254/latest/meta-data/",
      "curl -s http://100.64.0.1:4777/",
      "nmap 10.0.0.5",
    ]) {
      expect(evaluateCommandPolicy(cmd, flexibleScope).action, cmd).toBe("ask");
    }
  });

  test("allows explicitly in-scope lab hosts and ordinary in-scope targets", () => {
    const labScope: Scope = {
      target: "lab",
      inScope: ["*.target.com", "127.0.0.1", "10.0.0.0/8"],
      outOfScope: [],
      mode: "flexible",
    };
    expect(evaluateCommandPolicy("curl -s http://127.0.0.1:8080/", labScope).action).toBe("allow");
    expect(evaluateCommandPolicy("nmap 10.1.2.3", labScope).action).toBe("allow");
    expect(evaluateCommandPolicy("curl -s https://api.target.com/", flexibleScope).action).toBe("allow");
  });

  test("still blocks out-of-scope hosts", () => {
    expect(evaluateCommandPolicy("curl -s https://admin.target.com/", flexibleScope).action).toBe("block");
  });
});
