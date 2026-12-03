const SESSION_POLL_TARGET_RE =
  /\briftor_sessions\s+(?:status|list|children|read)\b|\/api\/(?:agent\/)?sessions\b/i;
const POLL_WAIT_PATTERN_RE =
  /\b(?:sleep\s+\d+|watch\b)|(?:\b(?:while|until|for)\b[\s\S]*\b(?:do|done)\b)/i;

/**
 * Detects busy-wait bash commands that poll Riftor subagent status in a loop
 * or sleep before checking sessions. Legitimate one-shot session inspections
 * and `riftor_sessions send` messages are allowed.
 */
export function isSubagentPollingCommand(command: string): boolean {
  if (!command || !SESSION_POLL_TARGET_RE.test(command)) return false;
  return POLL_WAIT_PATTERN_RE.test(command);
}
