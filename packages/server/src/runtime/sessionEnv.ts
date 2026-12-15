import type { AgentRole, Loose } from "@riftor/contracts";

/**
 * Environment variables an agent session may inherit from the control plane.
 * Control-plane tokens, Caido/Burp credentials, OSINT keys (for non-recon
 * roles), and arbitrary host secrets stay out of the agent process.
 */
export const SESSION_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "TERM",
  "COLORTERM",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "PI_CODING_AGENT_DIR",
  // Outbound HTTP/SOCKS proxies
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  // LLM provider auth & custom endpoints
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "OPENROUTER_API_KEY",
  "OPENROUTER_BASE_URL",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "ZAI_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_API_VERSION",
  "OLLAMA_HOST",
  "OLLAMA_API_KEY",
] as const;

export const NEVER_INHERIT_SESSION_ENV = new Set([
  "RIFTOR_AUTH_TOKEN",
  "RIFTOR_SESSION_TOKEN",
  "RIFTOR_NODE_TOKEN",
  "CAIDO_TOKEN",
  "BURP_MCP_TOKEN",
  "SHODAN_API_KEY",
  "GITHUB_TOKEN",
  "GITHUB_PAT",
]);

/**
 * Builds the base environment for an agent process from a source environment
 * (the control plane's, or a node daemon's): allowlisted variables plus any
 * `RIFTOR_PASSTHROUGH_ENV` opt-ins that are not on the never-inherit list.
 * Shared by local spawns and the node daemon so remote sessions never
 * inherit the daemon's full environment.
 */
export function buildAgentBaseEnv(
  source: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SESSION_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  const passthrough = source.RIFTOR_PASSTHROUGH_ENV;
  if (typeof passthrough === "string" && passthrough.trim().length > 0) {
    for (const rawKey of passthrough.split(",")) {
      const key = rawKey.trim();
      if (!key || NEVER_INHERIT_SESSION_ENV.has(key)) continue;
      const value = source[key];
      if (typeof value === "string" && value.length > 0) env[key] = value;
    }
  }
  return env;
}

/** The base environment, plus API keys for lookups if this is a recon session. */
export function buildSessionBaseEnv(
  source: Record<string, string | undefined>,
  role: AgentRole,
  reconKeys: Loose<{ shodanApiKey?: string; githubToken?: string }>,
): Record<string, string> {
  const env = buildAgentBaseEnv(source);
  // OSINT credentials are only needed by the recon path. Injecting them into
  // every session would expose them to any prompt-injected bash command.
  if (role === "recon") {
    if (reconKeys.shodanApiKey) env.SHODAN_API_KEY = reconKeys.shodanApiKey;
    if (reconKeys.githubToken) env.GITHUB_TOKEN = reconKeys.githubToken;
  }
  return env;
}
