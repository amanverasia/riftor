import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";
import type { BrokenToolInfo, Machine, MachineCapabilities, MachineProviders } from "@riftor/contracts";
import { omitUndefined } from "@riftor/contracts";
import { ExpectedError } from "../expectedError.ts";
import { checkLocalPiCredentialExpiry } from "./readiness.ts";

function shq(value: string): string {
  return String(value).replace(/'/g, "'\\''");
}

function resolveBinary(name: string): string | undefined {
  const home = homedir();
  const extraDirs = [
    join(home, ".bun/bin"),
    join(home, "go/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const pathDirs = (process.env.PATH || "").split(":").filter(Boolean);
  for (const dir of [...extraDirs, ...pathDirs]) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function checkTcpPort(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on("connect", () => done(true));
    sock.on("timeout", () => done(false));
    sock.on("error", () => done(false));
  });
}

const SECURITY_TOOLS = [
  "nmap",
  "subfinder",
  "httpx",
  "nuclei",
  "ffuf",
  "feroxbuster",
  "gobuster",
  "sqlmap",
  "nikto",
  "whatweb",
  "masscan",
  "dalfox",
  "gau",
  "waybackurls",
  "dig",
  "whois",
  "openssl",
  "curl",
  "jq",
];

const WORDLIST_PATHS = [
  "/usr/share/wordlists/dirb/common.txt",
  "/usr/share/seclists/Discovery/Web-Content/common.txt",
  "/usr/share/seclists/Discovery/Web-Content/raft-small-directories.txt",
  "/usr/share/wordlists/rockyou.txt",
  "/usr/share/seclists",
];

const TOOL_PROBE_FLAGS: Record<string, string[]> = {
  httpx: ["-version"],
  subfinder: ["-version"],
  nuclei: ["-version"],
  dalfox: ["version"],
  gau: ["-version"],
  ffuf: ["-V"],
  dig: ["-v"],
  openssl: ["version"],
  whois: ["--help"],
  gobuster: ["version"],
  waybackurls: ["-h"],
};

const LENIENT_EXIT_TOOLS = new Set(["whois", "dig", "waybackurls", "gobuster", "dalfox"]);

async function runQuickProbe(
  binaryPath: string,
  args: string[],
  timeoutMs = 2000,
): Promise<{ code: number | null; out: string; timedOut: boolean }> {
  try {
    const proc = Bun.spawn([binaryPath, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve("timeout");
      }, timeoutMs);
    });
    const exitedPromise = Promise.all([
      new Response(proc.stdout).text().catch(() => ""),
      new Response(proc.stderr).text().catch(() => ""),
      proc.exited,
    ]).then(([stdout, stderr, code]) => ({
      code,
      out: `${stdout}\n${stderr}`.trim(),
      timedOut: false,
    }));

    const res = await Promise.race([exitedPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);
    if (res === "timeout") {
      void proc.exited.catch(() => {});
      return { code: null, out: "", timedOut: true };
    }
    return res;
  } catch (err) {
    return {
      code: 127,
      out: err instanceof Error ? err.message : String(err),
      timedOut: false,
    };
  }
}

export async function runProcessWithTimeout(
  cmd: string[],
  opts: { timeoutMs: number; stdin?: Uint8Array | Buffer },
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  const proc = Bun.spawn(cmd, {
    env: process.env, // By default, Bun uses the environment it was started with.
    stdout: "pipe",
    stderr: "pipe",
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
  });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
      resolve("timeout");
    }, opts.timeoutMs);
  });
  const donePromise = Promise.all([
    new Response(proc.stdout).text().catch(() => ""),
    new Response(proc.stderr).text().catch(() => ""),
    proc.exited,
  ]).then(([stdout, stderr, code]) => ({ stdout, stderr, code }));

  const raced = await Promise.race([donePromise, timeoutPromise]);
  if (timer) clearTimeout(timer);
  if (raced === "timeout" || timedOut) {
    void proc.exited.catch(() => {});
    return { stdout: "", stderr: "", code: null, timedOut: true };
  }
  return { ...raced, timedOut: false };
}

async function verifyLocalTool(
  name: string,
  binaryPath: string,
): Promise<{ ok: boolean; broken?: BrokenToolInfo }> {
  try {
    const head = readFileSync(binaryPath, "utf8").slice(0, 180);
    if (head.startsWith("#!")) {
      const interp = head.slice(2).split(/\r?\n/)[0]?.trim().split(/\s+/)[0];
      if (interp && interp.startsWith("/") && !existsSync(interp)) {
        return {
          ok: false,
          broken: { name, path: binaryPath, reason: `Missing interpreter: ${interp}` },
        };
      }
      if (name === "httpx" && interp && interp.toLowerCase().includes("python")) {
        return {
          ok: false,
          broken: { name, path: binaryPath, reason: "Python httpx CLI found instead of ProjectDiscovery httpx" },
        };
      }
    }
  } catch {
    // Compiled binary or non-UTF8 header; verify via execution below
  }

  const probeArgs = TOOL_PROBE_FLAGS[name] ?? ["--version"];
  const res = await runQuickProbe(binaryPath, probeArgs, 2000);
  const lower = res.out.toLowerCase();

  if (
    lower.includes("bad interpreter") ||
    lower.includes("library not loaded") ||
    lower.includes("dyld:") ||
    res.code === 126 ||
    res.code === 127
  ) {
    return {
      ok: false,
      broken: {
        name,
        path: binaryPath,
        reason: (res.out.split(/\r?\n/)[0] || `Exit code ${res.code}`).slice(0, 140),
      },
    };
  }

  if (name === "httpx") {
    const looksPd = lower.includes("projectdiscovery") || lower.includes("current version");
    if (!looksPd && !res.timedOut) {
      if (lower.includes("usage: httpx") && !lower.includes("-status-code")) {
        return {
          ok: false,
          broken: {
            name: "httpx",
            path: binaryPath,
            reason: "Python httpx CLI found instead of ProjectDiscovery httpx",
          },
        };
      }
      if (res.code !== 0) {
        return {
          ok: false,
          broken: {
            name: "httpx",
            path: binaryPath,
            reason: (res.out.split(/\r?\n/)[0] || `Exit code ${res.code}`).slice(0, 140),
          },
        };
      }
    }
  } else if (!res.timedOut && res.code !== 0 && !LENIENT_EXIT_TOOLS.has(name)) {
    return {
      ok: false,
      broken: {
        name,
        path: binaryPath,
        reason: (res.out.split(/\r?\n/)[0] || `Exited ${res.code}`).slice(0, 140),
      },
    };
  }

  return { ok: true };
}

export async function probeLocalMachine(): Promise<MachineCapabilities> {
  const host = osHostname();
  let osRelease = "";
  try {
    if (existsSync("/etc/os-release")) {
      osRelease = readFileSync("/etc/os-release", "utf8").toLowerCase();
    }
  } catch {
    // ignore
  }
  const isKali =
    host.toLowerCase().includes("kali") ||
    existsSync("/etc/kali-menu") ||
    existsSync("/usr/share/kali-defaults") ||
    osRelease.includes("kali");

  const providers = omitUndefined<MachineProviders>({
    omp: resolveBinary("omp"),
    pi: resolveBinary("pi"),
    claude: resolveBinary("claude"),
    codex: resolveBinary("codex"),
  });

  const candidates = SECURITY_TOOLS.map((name) => ({ name, path: resolveBinary(name) })).filter(
    (c): c is { name: string; path: string } => Boolean(c.path),
  );
  const verified = await Promise.all(
    candidates.map(async (c) => ({ name: c.name, res: await verifyLocalTool(c.name, c.path) })),
  );
  const tools: string[] = [];
  const brokenTools: BrokenToolInfo[] = [];
  for (const item of verified) {
    if (item.res.ok) tools.push(item.name);
    else if (item.res.broken) brokenTools.push(item.res.broken);
  }

  const wordlists = WORDLIST_PATHS.filter((p) => existsSync(p));
  const caidoDetected = await checkTcpPort("127.0.0.1", 8080);
  let providerAuthStatus: MachineCapabilities["providerAuthStatus"];
  if (providers.pi) {
    const piExpiry = checkLocalPiCredentialExpiry();
    if (piExpiry.expired) {
      providerAuthStatus = {
        pi: {
          expired: true,
          expiredProviders: [...piExpiry.expiredProviders],
          ...(piExpiry.detail ? { detail: piExpiry.detail } : {}),
        },
      };
    }
  }

  return {
    hostname: host,
    os: `${process.platform}/${process.arch}`,
    isKali,
    providers,
    tools,
    ...(brokenTools.length > 0 ? { brokenTools } : {}),
    wordlists,
    caidoDetected,
    ...(providerAuthStatus ? { providerAuthStatus } : {}),
  };
}

function baseSshArgs(machine: Machine): string[] {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=15",
  ];
  if (machine.sshPort && machine.sshPort !== 22) {
    args.push("-p", String(machine.sshPort));
  }
  if (machine.sshIdentityFile) {
    args.push("-i", machine.sshIdentityFile);
  }
  return args;
}

/**
 * POSIX-sh probe run on SSH hosts. Besides discovering providers and tools, it flags
 * tools whose launcher script points at a missing interpreter, and the Python `httpx`
 * CLI shadowing ProjectDiscovery httpx, mirroring `verifyLocalTool` without executing them.
 */
export function buildRemoteProbeScript(tools: readonly string[] = SECURITY_TOOLS): string {
  return `
export PATH="$HOME/.bun/bin:$HOME/go/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
HN=$(hostname 2>/dev/null || echo unknown)
OS="$(uname -s 2>/dev/null | tr '[:upper:]' '[:lower:]')/$(uname -m 2>/dev/null)"
KALI=0
if [ -f /etc/os-release ] && grep -qi kali /etc/os-release; then KALI=1; fi
if [ -d /etc/kali-menu ] || [ -d /usr/share/kali-defaults ]; then KALI=1; fi
OMP=$(command -v omp 2>/dev/null || true)
PI=$(command -v pi 2>/dev/null || true)
CLAUDE=$(command -v claude 2>/dev/null || true)
CODEX=$(command -v codex 2>/dev/null || true)
TOOLS=""
BROKEN=""
for t in ${tools.join(" ")}; do
  p=$(command -v "$t" 2>/dev/null) || continue
  case "$p" in /*) ;; *) TOOLS="$TOOLS $t"; continue ;; esac
  if [ "$(head -c 2 "$p" 2>/dev/null)" = '#!' ]; then
    first=$(head -n 1 "$p" 2>/dev/null | tr -d '\\r')
  else
    first=""
  fi
  case "$first" in
    '#!'*)
      interp=$(printf '%s' "\${first#??}" | awk '{print $1}')
      if [ "\${interp#/}" != "$interp" ] && [ ! -x "$interp" ]; then BROKEN="$BROKEN $t|missing_interpreter|$interp|$p"; continue; fi
      if [ "$t" = httpx ] && printf '%s' "$first" | grep -qi python; then BROKEN="$BROKEN $t|python_httpx||$p"; continue; fi
      ;;
  esac
  TOOLS="$TOOLS $t"
done
printf '{"hostname":"%s","os":"%s","isKali":%s,"providers":{"omp":"%s","pi":"%s","claude":"%s","codex":"%s"},"tools":"%s","broken":"%s"}\\n' "$HN" "$OS" "$([ $KALI -eq 1 ] && echo true || echo false)" "$OMP" "$PI" "$CLAUDE" "$CODEX" "$TOOLS" "$BROKEN"
`;
}

/**
 * ssh joins its trailing arguments with spaces and hands the result to the remote
 * login shell, so the script must travel as one single-quoted `sh -c` argument —
 * otherwise only `sh -c export` runs in sh and the rest leaks into the login shell.
 */
export function buildRemoteProbeCommand(tools: readonly string[] = SECURITY_TOOLS): string {
  return `sh -c '${shq(buildRemoteProbeScript(tools))}'`;
}

function parseBrokenTokens(raw: string): BrokenToolInfo[] {
  const out: BrokenToolInfo[] = [];
  for (const token of raw.trim().split(/\s+/).filter(Boolean)) {
    const [name, kind, interp, path] = token.split("|");
    if (!name) continue;
    const reason =
      kind === "python_httpx"
        ? "Python httpx CLI found instead of ProjectDiscovery httpx"
        : kind === "missing_interpreter"
          ? `Missing interpreter: ${interp || "unknown"}`
          : kind || "Failed verification";
    out.push({ name, ...(path ? { path } : {}), reason });
  }
  return out;
}

/** Parse the last JSON line printed by `buildRemoteProbeScript`. Throws on malformed output. */
export function parseRemoteProbeOutput(stdout: string, fallbackHostname: string): MachineCapabilities {
  const parsed = JSON.parse(stdout.trim().split("\n").pop() || "{}") as {
    hostname?: string;
    os?: string;
    isKali?: boolean;
    providers?: Record<string, string>;
    tools?: string;
    broken?: string;
  };
  const providers = omitUndefined<MachineProviders>({
    omp: parsed.providers?.omp || undefined,
    pi: parsed.providers?.pi || undefined,
    claude: parsed.providers?.claude || undefined,
    codex: parsed.providers?.codex || undefined,
  });
  const brokenTools = parseBrokenTokens(parsed.broken || "");
  return {
    hostname: parsed.hostname || fallbackHostname,
    os: parsed.os || "linux",
    isKali: Boolean(parsed.isKali),
    providers,
    tools: (parsed.tools || "").trim().split(/\s+/).filter(Boolean),
    ...(brokenTools.length > 0 ? { brokenTools } : {}),
    wordlists: [],
    caidoDetected: false,
  };
}

export async function probeSshMachine(
  machine: Machine,
  timeoutMs = 15_000,
): Promise<{
  online: boolean;
  capabilities: MachineCapabilities;
  error?: string;
}> {
  if (!machine.sshTarget) {
    return {
      online: false,
      capabilities: machine.capabilities,
      error: "Missing sshTarget",
    };
  }
  const { stdout, stderr, code, timedOut } = await runProcessWithTimeout(
    ["ssh", "-T", ...baseSshArgs(machine), machine.sshTarget, buildRemoteProbeCommand()],
    { timeoutMs },
  );

  if (timedOut) {
    return {
      online: false,
      capabilities: machine.capabilities,
      error: `SSH probe timed out after ${timeoutMs}ms`,
    };
  }

  if (code !== 0) {
    return {
      online: false,
      capabilities: machine.capabilities,
      error: stderr.trim() || `ssh exited with code ${code}`,
    };
  }

  try {
    return { online: true, capabilities: parseRemoteProbeOutput(stdout, machine.sshTarget) };
  } catch (err) {
    return {
      online: false,
      capabilities: machine.capabilities,
      error: `Failed to parse remote probe output: ${String(err)}`,
    };
  }
}

export async function stageExtensionToSshMachine(
  machine: Machine,
  extensionBundlePath: string,
  timeoutMs = 15_000,
): Promise<string> {
  if (!machine.sshTarget) throw new ExpectedError("Missing sshTarget", 409);
  const bytes = await readFile(extensionBundlePath);
  const remotePath = "~/.riftor/runtime/riftor-extension.mjs";
  const upload = `mkdir -p ~/.riftor/runtime && cat > ${remotePath}.$$ && mv -f ${remotePath}.$$ ${remotePath}`;
  const { stderr, code, timedOut } = await runProcessWithTimeout(
    ["ssh", ...baseSshArgs(machine), machine.sshTarget, remoteShellCommand(upload)],
    { timeoutMs, stdin: bytes },
  );
  if (timedOut) {
    throw new ExpectedError(`Staging extension to ${machine.sshTarget} timed out after ${timeoutMs}ms`, 502);
  }
  if (code !== 0) {
    throw new ExpectedError(`Failed to stage extension to ${machine.sshTarget}: ${stderr.trim() || code}`, 502);
  }
  return remotePath;
}

/**
 * ssh joins its trailing args with spaces for the remote login shell, so a command
 * passed as `"sh", "-lc", cmd` runs only `sh -lc <first word>` and leaks the rest
 * into the login shell (losing `export PATH=…`, and breaking under fish).
 * Wrap the whole command as one single-quoted argument instead.
 */
export function remoteShellCommand(cmd: string): string {
  return `sh -lc '${shq(cmd)}'`;
}

/** Adds the folders where agents and tools are usually installed, because `sshd` sets a short PATH. */
const REMOTE_PATH = 'export PATH="$HOME/.bun/bin:$HOME/go/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"';

/**
 * Prints what `stopAgentProcess` would end: the agent's descendants, and commands whose shell has
 * ended. The latter need the environment, which the `ps` of BusyBox can't show.
 * There's no `case`, because the old bash of macOS doesn't understand it inside `$( )`.
 */
const FIND_AGENT_PROCESSES = `columns="-o pid= -o ppid= -o pgid= -o args="
if [ "$(uname)" = Darwin ]; then environment=-E; else environment=e; fi
{ ps -A -ww $columns "$environment" || ps -A $columns; } | awk -v agent="$agent" -v session="$session" '
{ parent[$1] = $2; group[$1] = $3; if (index($0, "RIFTOR_SESSION_ID=" session)) inherited[$1] = 1 }
END {
  family[agent] = 1
  do {
    more = 0
    for (pid in parent) if (!(pid in family) && (parent[pid] in family)) { family[pid] = 1; more = 1 }
  } while (more)
  for (pid in parent) if ((pid in family) || ((pid in inherited) && !(group[pid] in parent))) print pid
}'`;

/**
 * Starts an agent on an SSH machine. `sshd` leaves everything running when a connection ends, so
 * a shell passes the input on to the agent, and ends the agent with its commands when it stops.
 * It uses `dd`, because `cat` may wait for more input before it passes any on.
 */
export function buildSshRpcLaunch(opts: {
  machine: Machine;
  remoteBinary: string;
  provider: "omp" | "pi" | "acp";
  workdir: string;
  sessionId: string;
  continueSession?: boolean;
  model?: string | undefined;
  thinkingLevel?: string | undefined;
  localServerPort: number;
  remoteTunnelPort: number;
  env: Record<string, string>;
}): { command: string; args: string[]; input: string } {
  const agent = [
    `'${shq(opts.remoteBinary)}' --mode ${opts.provider === "acp" ? "acp" : "rpc"} --session-dir "$dir"`,
    ...(opts.continueSession ? ["--continue"] : []),
    '--no-extensions -e "$HOME/.riftor/runtime/riftor-extension.mjs"',
    ...(opts.model ? [`--model '${shq(opts.model)}'`] : []),
    ...(opts.thinkingLevel ? [`--thinking '${shq(opts.thinkingLevel)}'`] : []),
  ].join(" ");
  const workdir = `'${shq(opts.workdir)}'`;

  const remoteCmd = `${REMOTE_PATH}
session='${opts.sessionId.replace(/[^a-zA-Z0-9_-]/g, "")}'
dir="$HOME/.riftor/sessions/$session"
mkdir -p "$dir" ${workdir} && cd ${workdir} && rm -f "$dir/input" && mkfifo -m 600 "$dir/input" || exit
IFS= read -r variables
exec 3<&0
(eval "export $variables"; exec ${agent}) < "$dir/input" 3<&- &
agent=$!
(
  exec > "$dir/input" 2> /dev/null
  rm -f "$dir/input"
  dd bs=65536 <&3
  running=$(
    ${FIND_AGENT_PROCESSES}
  )
  kill -s TERM $running; sleep 3; kill -s KILL $running
) &
wait "$agent"`;

  return {
    command: "ssh",
    args: [
      "-T",
      ...baseSshArgs(opts.machine),
      "-o",
      "ExitOnForwardFailure=yes",
      "-R",
      `127.0.0.1:${opts.remoteTunnelPort}:127.0.0.1:${opts.localServerPort}`,
      opts.machine.sshTarget!,
      remoteShellCommand(remoteCmd),
    ],
    // Not in the command, because other users can see that in the process list.
    input: `${Object.entries(opts.env).map(([name, value]) => `${name}='${shq(value)}'`).join(" ")}\n`,
  };
}

export function buildSshBareRpcLaunch(machine: Machine, remoteBinary: string): { command: string; args: string[] } {
  const remoteCmd = `${REMOTE_PATH}; exec '${shq(remoteBinary)}' --mode rpc --no-session --no-extensions`;
  return {
    command: "ssh",
    args: ["-T", ...baseSshArgs(machine), machine.sshTarget!, remoteShellCommand(remoteCmd)],
  };
}
