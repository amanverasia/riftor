import { describe, expect, test } from "bun:test";
import { isSubagentPollingCommand } from "./pollingGuard.ts";
import { buildRiftorSystemPrompt } from "./prompts.ts";

describe("pollingGuard & orchestrator no-polling prompts", () => {
  test("blocks bash busy-wait loops polling subagent status", () => {
    expect(
      isSubagentPollingCommand(
        'while [ "$(riftor_sessions status --sessionId ses_5af5f6ae | jq -r .status)" = "working" ]; do sleep 60; done',
      ),
    ).toBe(true);
    expect(
      isSubagentPollingCommand("until riftor_sessions children | grep idle; do sleep 15; done"),
    ).toBe(true);
    expect(
      isSubagentPollingCommand("sleep 30 && riftor_sessions read --sessionId ses_123"),
    ).toBe(true);
    expect(
      isSubagentPollingCommand("watch -n 10 riftor_sessions list"),
    ).toBe(true);
    expect(
      isSubagentPollingCommand(
        "while true; do curl -s http://127.0.0.1:4190/api/agent/sessions/ses_123; sleep 10; done",
      ),
    ).toBe(true);
  });

  test("allows legitimate one-shot session commands, steer messages, and unrelated target loops", () => {
    expect(isSubagentPollingCommand("riftor_sessions status --sessionId ses_5af5f6ae")).toBe(false);
    expect(isSubagentPollingCommand("riftor_sessions children")).toBe(false);
    expect(
      isSubagentPollingCommand(
        'riftor_sessions send --sessionId ses_123 --message "sleep 5 and check rate limit"',
      ),
    ).toBe(false);
    expect(isSubagentPollingCommand("sleep 2 && curl -s https://target.example/")).toBe(false);
    expect(
      isSubagentPollingCommand('for h in a.example b.example; do httpx -u "$h"; done'),
    ).toBe(false);
  });

  test("instructs orchestrator roles to end turn instead of polling", () => {
    for (const role of ["orchestrator", "red_teamer", "report_maker", "planner"] as const) {
      const prompt = buildRiftorSystemPrompt({
        role,
        noiseProfile: "balanced",
        nonce: "testnonce",
        snapshot: null,
      });
      expect(prompt).toContain("[SUBAGENT REPORT]");
      expect(prompt).toContain("end your turn immediately");
      expect(prompt).toContain("Never poll subagent status");
    }
  });
});
