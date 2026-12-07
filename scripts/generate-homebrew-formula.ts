import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const HOMEBREW_TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const;

export type HomebrewTarget = (typeof HOMEBREW_TARGETS)[number];

export interface RenderHomebrewFormulaOptions {
  version: string;
  repo?: string;
  checksums: Record<string, string>;
}

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Parses a SHA256SUMS.txt payload into a map of normalized artifact filename -> lowercase 64-hex hash.
 */
export function parseSha256Sums(text: string): Record<string, string> {
  const checksums: Record<string, string> = {};
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const match = trimmed.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!match) {
      throw new Error(`Invalid SHA256SUMS entry at line ${index + 1}: ${trimmed}`);
    }

    const hash = match[1]?.toLowerCase();
    const rawName = match[2] ?? "";
    const normalizedPath = rawName.trim().replace(/^\*/, "").replace(/^\.\//, "");
    const fileName = normalizedPath.split("/").pop()?.trim() ?? "";

    if (!hash || !SHA256_HEX_RE.test(hash)) {
      throw new Error(`Invalid SHA-256 digest at line ${index + 1}`);
    }
    if (!fileName) {
      throw new Error(`Missing artifact filename at line ${index + 1}`);
    }

    const existing = checksums[fileName];
    if (existing && existing !== hash) {
      throw new Error(`Conflicting SHA-256 digests for ${fileName}`);
    }
    checksums[fileName] = hash;
  }

  return checksums;
}

/**
 * Renders a Homebrew Ruby formula for Riftor across all 4 macOS/Linux release targets.
 */
export function renderHomebrewFormula(options: RenderHomebrewFormulaOptions): string {
  const version = options.version.trim().replace(/^v/, "");
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid semver version "${options.version}"`);
  }

  const repo = (options.repo ?? "amanverasia/riftor").trim();
  if (!REPO_RE.test(repo)) {
    throw new Error(`Invalid GitHub repository "${repo}" (expected owner/repo)`);
  }

  const resolved: Record<HomebrewTarget, string> = {
    "darwin-arm64": "",
    "darwin-x64": "",
    "linux-arm64": "",
    "linux-x64": "",
  };

  for (const target of HOMEBREW_TARGETS) {
    const archiveName = `riftor-${target}.tar.gz`;
    const rawHash = options.checksums[target] ?? options.checksums[archiveName];
    if (!rawHash) {
      throw new Error(`Missing SHA-256 checksum for target "${target}" (${archiveName})`);
    }
    const normalizedHash = rawHash.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(normalizedHash)) {
      throw new Error(`Invalid SHA-256 checksum for target "${target}": "${rawHash}"`);
    }
    resolved[target] = normalizedHash;
  }

  return `# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/${repo}"
  version "${version}"

  on_macos do
    on_arm do
      url "https://github.com/${repo}/releases/download/v${version}/riftor-darwin-arm64.tar.gz"
      sha256 "${resolved["darwin-arm64"]}"
    end

    on_intel do
      url "https://github.com/${repo}/releases/download/v${version}/riftor-darwin-x64.tar.gz"
      sha256 "${resolved["darwin-x64"]}"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/${repo}/releases/download/v${version}/riftor-linux-arm64.tar.gz"
      sha256 "${resolved["linux-arm64"]}"
    end

    on_intel do
      url "https://github.com/${repo}/releases/download/v${version}/riftor-linux-x64.tar.gz"
      sha256 "${resolved["linux-x64"]}"
    end
  end

  def install
    libexec.install "riftor", "riftor-extension.mjs", "web-dist"
    chmod 0755, libexec/"riftor"
    bin.write_env_script libexec/"riftor",
      RIFTOR_EXTENSION_PATH: libexec/"riftor-extension.mjs",
      RIFTOR_WEB_DIST:       libexec/"web-dist"
  end

  test do
    output = shell_output("#{bin}/riftor --help")
    assert_match "Usage:", output
  end
end
`;
}

function printUsage(): void {
  console.log(`Usage: generate-homebrew-formula.ts --version <semver> --checksums <file> [--out <file>] [--repo <owner/repo>]

Options:
  --version <semver>    Release version (e.g. 1.2.0 or v1.2.0)
  --checksums <file>    Path to SHA256SUMS.txt
  --out <file>          Write generated formula to file instead of stdout
  --repo <owner/repo>   GitHub repository slug (default: amanverasia/riftor)
  -h, --help            Show this help message`);
}

function parseCliArgs(argv: string[]): {
  help: boolean;
  version?: string;
  checksums?: string;
  out?: string;
  repo?: string;
} {
  let help = false;
  let version: string | undefined;
  let checksums: string | undefined;
  let out: string | undefined;
  let repo: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }

    const eqIndex = arg.indexOf("=");
    const key = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    let value: string | undefined;
    if (eqIndex >= 0) {
      value = arg.slice(eqIndex + 1);
    } else {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for option "${key}"`);
      }
      value = next;
      i++;
    }

    if (key === "--version") {
      version = value;
    } else if (key === "--checksums") {
      checksums = value;
    } else if (key === "--out") {
      out = value;
    } else if (key === "--repo") {
      repo = value;
    } else {
      throw new Error(`Unknown option "${key}"`);
    }
  }

  return { help, version, checksums, out, repo };
}

function runCli(argv: string[]): void {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    printUsage();
    return;
  }

  if (!parsed.version) {
    throw new Error("Missing required --version <semver> argument");
  }
  if (!parsed.checksums) {
    throw new Error("Missing required --checksums <file> argument");
  }

  const checksumsText = readFileSync(resolve(parsed.checksums), "utf8");
  const checksums = parseSha256Sums(checksumsText);
  const formula = renderHomebrewFormula({
    version: parsed.version,
    repo: parsed.repo,
    checksums,
  });

  if (parsed.out) {
    const resolvedOut = resolve(parsed.out);
    mkdirSync(dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, formula, "utf8");
  } else {
    process.stdout.write(formula);
  }
}

if (import.meta.main) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
