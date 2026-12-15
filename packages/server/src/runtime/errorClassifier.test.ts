import { describe, expect, test } from "bun:test";
import { classifySessionError } from "./errorClassifier.ts";

describe("classifySessionError", () => {
  test("returns unknown for empty, null, undefined, or unrecognized messages", () => {
    expect(classifySessionError(null)).toBe("unknown");
    expect(classifySessionError(undefined)).toBe("unknown");
    expect(classifySessionError("")).toBe("unknown");
    expect(classifySessionError("   ")).toBe("unknown");
    expect(classifySessionError("Unexpected JSON parse failure in custom plugin")).toBe("unknown");
  });

  test("classifies provider authentication failures accurately", () => {
    const authMessages = [
      "Provider error (opencode-go/deepseek-v4.1-flash): 401 Invalid credential (type=authentication_error)",
      "HTTP status 401 Unauthorized",
      "invalid_api_key provided for provider",
      "Missing API key for anthropic",
      "Set ANTHROPIC_API_KEY in environment",
      "Expired token: please re-run login",
      "Invalid credential supplied",
      "Credentials could not be loaded",
      "User is not authenticated",
      "Login required before starting session",
      "OAuth refresh failed",
      "Access token expired for provider",
    ];

    for (const msg of authMessages) {
      expect(classifySessionError(msg)).toBe("provider_auth");
    }
  });

  test("classifies machine offline and node connectivity failures accurately", () => {
    const offlineMessages = [
      'Remote node "mch_kali" is offline',
      'Remote node "oauth-401" is offline',
      "Remote node offline",
      'Remote node "mch_kali" disconnected',
      "Node RPC timeout after 15000ms (mch_kali)",
      "SSH connection lost during execution",
      "write EPIPE: Broken pipe",
      "connect ECONNREFUSED 100.64.0.12:22",
      "connect EHOSTUNREACH 100.64.0.12",
      "connect ENETUNREACH 10.0.0.5",
    ];

    for (const msg of offlineMessages) {
      expect(classifySessionError(msg)).toBe("machine_offline");
    }
  });

  test("classifies approval gate blocks accurately", () => {
    const approvalMessages = [
      "Blocked at approval gate for billing.example.com",
      "Session awaiting approval from operator",
      "Target rejected: out_of_scope host",
      "Action denied by operator",
    ];

    for (const msg of approvalMessages) {
      expect(classifySessionError(msg)).toBe("approval_blocked");
    }
  });

  test("classifies provider runtime errors accurately", () => {
    const runtimeMessages = [
      "HTTP 429 Too Many Requests",
      "Rate limit exceeded for organization",
      "Anthropic API overloaded_error (529)",
      "Upstream returned 500 Internal Server Error",
      "Bad Gateway 502 from provider",
      "Service unavailable (503)",
      "Maximum context length exceeded",
      "Model not found: foo/bar",
      "Provider error: upstream stream aborted",
      "Exited with code 1",
      "RPC request prompt timed out after 30000ms",
      "Request timeout waiting for completion",
      "spawn omp ENOENT",
      "Failed to spawn child process",
    ];

    for (const msg of runtimeMessages) {
      expect(classifySessionError(msg)).toBe("provider_runtime");
    }
  });

  test("does not misclassify larger numbers containing status code digits", () => {
    expect(classifySessionError("Buffer size 15000 bytes exceeded custom limit")).toBe("unknown");
    expect(classifySessionError("Port 4010 failed validation")).toBe("unknown");
    expect(classifySessionError("Node RPC timeout after 15000ms (mch_1)")).toBe("machine_offline");
  });
});
