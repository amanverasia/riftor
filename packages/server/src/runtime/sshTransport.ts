import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";
import type { Machine, MachineCapabilities, MachineProviders } from "@riftor/contracts";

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

  const providers: MachineProviders = {
    omp: resolveBinary("omp"),
    pi: resolveBinary("pi"),
    claude: resolveBinary("claude"),
    codex: resolveBinary("codex"),
  };

  const tools = SECURITY_TOOLS.filter((t) => Boolean(resolveBinary(t)));
  const wordlists = WORDLIST_PATHS.filter((p) => existsSync(p));
  const caidoDetected = await checkTcpPort("127.0.0.1", 8080);

  return {
    hostname: host,
    os: `${process.platform}/${process.arch}`,
    isKali,
    providers,
    tools,
    wordlists,
    caidoDetected,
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

const REMOTE_PROBE_SCRIPT = `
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
for t in nmap subfinder httpx nuclei ffuf feroxbuster gobuster sqlmap nikto whatweb masscan dalfox gau waybackurls dig whois openssl curl jq; do
  if command -v "$t" >/dev/null 2>&1; then TOOLS="$TOOLS $t"; fi
done
printf '{"hostname":"%s","os":"%s","isKali":%s,"providers":{"omp":"%s","pi":"%s","claude":"%s","codex":"%s"},"tools":"%s"}\\n' "$HN" "$OS" "$([ $KALI -eq 1 ] && echo true || echo false)" "$OMP" "$PI" "$CLAUDE" "$CODEX" "$TOOLS"
`;

export async function probeSshMachine(machine: Machine): Promise<{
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
  const proc = Bun.spawn(
    ["ssh", ...baseSshArgs(machine), machine.sshTarget, "sh", "-c", REMOTE_PROBE_SCRIPT],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (code !== 0) {
    return {
      online: false,
      capabilities: machine.capabilities,
      error: stderr.trim() || `ssh exited with code ${code}`,
    };
  }

  try {
    const parsed = JSON.parse(stdout.trim().split("\n").pop() || "{}") as {
      hostname?: string;
      os?: string;
      isKali?: boolean;
      providers?: Record<string, string>;
      tools?: string;
    };
    const providers: MachineProviders = {
      omp: parsed.providers?.omp || undefined,
      pi: parsed.providers?.pi || undefined,
      claude: parsed.providers?.claude || undefined,
      codex: parsed.providers?.codex || undefined,
    };
    return {
      online: true,
      capabilities: {
        hostname: parsed.hostname || machine.sshTarget,
        os: parsed.os || "linux",
        isKali: Boolean(parsed.isKali),
        providers,
        tools: (parsed.tools || "").trim().split(/\s+/).filter(Boolean),
        wordlists: [],
        caidoDetected: false,
      },
    };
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
): Promise<string> {
  if (!machine.sshTarget) throw new Error("Missing sshTarget");
  const bytes = await readFile(extensionBundlePath);
  const remotePath = "~/.riftor/runtime/riftor-extension.mjs";
  const proc = Bun.spawn(
    [
      "ssh",
      ...baseSshArgs(machine),
      machine.sshTarget,
      "sh",
      "-c",
      `mkdir -p ~/.riftor/runtime && cat > ${remotePath}`,
    ],
    { stdin: bytes, stdout: "pipe", stderr: "pipe" },
  );
  const [stderr, code] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`Failed to stage extension to ${machine.sshTarget}: ${stderr.trim() || code}`);
  }
  return remotePath;
}

export function buildSshRpcLaunch(opts: {
  machine: Machine;
  remoteBinary: string;
  provider: "omp" | "pi" | "acp";
  workdir: string;
  sessionId?: string;
  continueSession?: boolean;
  localServerPort: number;
  remoteTunnelPort: number;
  env: Record<string, string>;
}): { command: string; args: string[] } {
  const mode = opts.provider === "acp" ? "acp" : "rpc";
  const envExports = Object.entries(opts.env)
    .map(([k, v]) => `${k}='${shq(v)}'`)
    .join(" ");

  const safeSessionId = opts.sessionId?.replace(/[^a-zA-Z0-9_-]/g, "");
  const sessionDirExpr = safeSessionId ? `"$HOME/.riftor/sessions/${safeSessionId}"` : "";
  const sessionFlags = safeSessionId
    ? `--session-dir ${sessionDirExpr}${opts.continueSession ? " --continue" : ""}`
    : "--no-session";
  const prepSessionDir = safeSessionId ? `mkdir -p ${sessionDirExpr} && ` : "";

  const remoteCmd = [
    `export PATH="$HOME/.bun/bin:$HOME/go/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";`,
    `${prepSessionDir}mkdir -p '${shq(opts.workdir)}' && cd '${shq(opts.workdir)}' &&`,
    `${envExports}`,
    `exec '${shq(opts.remoteBinary)}' --mode ${mode} ${sessionFlags} --no-extensions -e "$HOME/.riftor/runtime/riftor-extension.mjs"`,
  ].join(" ");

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
      "sh",
      "-lc",
      remoteCmd,
    ],
  };
}

export function buildSshBareRpcLaunch(machine: Machine, remoteBinary: string): { command: string; args: string[] } {
  const remoteCmd = [
    `export PATH="$HOME/.bun/bin:$HOME/go/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";`,
    `exec '${shq(remoteBinary)}' --mode rpc --no-session --no-extensions`,
  ].join(" ");
  return {
    command: "ssh",
    args: ["-T", ...baseSshArgs(machine), machine.sshTarget!, "sh", "-lc", remoteCmd],
  };
}
