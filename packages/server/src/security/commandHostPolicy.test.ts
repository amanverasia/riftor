import { describe, expect, test } from "bun:test";
import type { Scope } from "@riftor/contracts";
import { evaluateCommandPolicy } from "./policy.ts";

// Regression tests for #130 at the policy gate: the explicit remote-target
// and single-`&` forms must be scope-checked, code fragments must not prompt.
describe("evaluateCommandPolicy command hosts (#130)", () => {
  const scope: Scope = {
    target: "example.com",
    inScope: ["*.example.com", "10.10.0.0/16"],
    outOfScope: ["payments.example.com", "10.10.99.0/24"],
    mode: "strict",
  };

  test("scope-checks ssh/scp/dig explicit targets", () => {
    const ssh = evaluateCommandPolicy("ssh user@other.io", scope);
    expect(ssh.matchedHosts).toEqual(["other.io"]);
    expect(ssh.action).toBe("ask");

    const scp = evaluateCommandPolicy("scp file user@10.10.99.5:/tmp", scope);
    expect(scp.matchedHosts).toEqual(["10.10.99.5"]);
    expect(scp.action).toBe("block");

    const dig = evaluateCommandPolicy("dig @10.10.99.1 example.com", scope);
    expect(dig.matchedHosts).toContain("10.10.99.1");
    expect(dig.action).toBe("block");

    expect(evaluateCommandPolicy("ssh user@api.example.com", scope).action).toBe("allow");
  });

  test("scope-checks commands after a single &", () => {
    const decision = evaluateCommandPolicy("cat x.txt & curl https://other.io", scope);
    expect(decision.matchedHosts).toEqual(["other.io"]);
    expect(decision.action).toBe("ask");
  });

  test("does not prompt for code fragments", () => {
    const py = evaluateCommandPolicy('python3 -c "print(res.send(d.items))"', scope);
    expect(py.matchedHosts).toEqual([]);
    expect(py.action).toBe("allow");

    const js = evaluateCommandPolicy("console.log(obj.value)", scope);
    expect(js.matchedHosts).toEqual([]);
    expect(js.action).toBe("allow");
  });
});
