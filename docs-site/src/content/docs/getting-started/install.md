---
title: Install
description: Install Riftor with Homebrew, the shell installer, a release binary, or from source.
---

Riftor ships as a standalone binary for macOS and Linux (arm64 and x64). The binary needs no Bun or Node on the machine. You also need at least one agent CLI (`omp` or `pi`) installed and signed in on any machine that will run sessions.

## Shell installer

```sh
curl -fsSL https://riftor.dev/install.sh | sh
```

The script detects your OS and CPU, downloads the matching release tarball, checks it against the release's `SHA256SUMS.txt`, and installs the binary, the extension bundle and the Web UI assets. If a download breaks off, it tries up to five times. A wrapper is placed in `~/.local/bin`, so make sure that directory is on your `PATH`.

When you run it from a terminal, the installer shows a progress bar for the download and asks which profile you want:

- **Minimal**: the Riftor CLI, control plane and Web UI. This is the default.
- **Full**: Minimal plus headless Chromium for the [Riftor Browser](/guides/browser/), set up with [`riftor browser install`](/reference/cli/#riftor-browser). If a Chromium-based browser is already installed, nothing extra is downloaded.

If the Chromium step fails, the install still succeeds and you can retry later with `riftor browser install`. Managed Chromium covers macOS (arm64 and x64) and Linux x64 only: on Linux arm64 there is no managed build to retry, so install Chromium with your package manager or set `RIFTOR_BROWSER_PATH` to a Chromium binary. Without a terminal (in CI, or with output redirected) the installer never prompts and uses Minimal unless you ask for Full.

Options (pass them after `sh -s --` when piping):

| Option | Default | Meaning |
| --- | --- | --- |
| `--version <tag>` | latest release | Release tag or version to install. |
| `--install-dir <dir>` | `$HOME/.local/share/riftor` | Dedicated directory for the binary and assets (see below). |
| `--bin-dir <dir>` | `$HOME/.local/bin` | Where the wrapper goes. |
| `--base-url <url>` | none | Custom release base URL that holds `SHA256SUMS.txt` and the tarballs. |
| `--repo <owner/repo>` | `amanverasia/riftor` | GitHub repository slug. |
| `--minimal` | prompt | Install Riftor only. Skips the prompt. |
| `--full` | prompt | Also set up headless Chromium. Skips the prompt. |

The same settings can be given as environment variables: `RIFTOR_VERSION`, `RIFTOR_INSTALL_DIR`, `RIFTOR_BIN_DIR`, `RIFTOR_RELEASE_BASE_URL`, `RIFTOR_REPO` and `RIFTOR_INSTALL_PROFILE` (`minimal` or `full`).

The install directory must be dedicated to Riftor. The installer writes a `.riftor-install` marker file into it and replaces the Riftor payload on each install or `riftor update`, preserving any other files you keep there. It refuses shared directories such as `$HOME` or `~/.local/bin`, and existing non-empty directories that are not a Riftor install, rather than deleting their contents. Installs from before the marker existed are recognised by their payload files and keep updating.

```sh
curl -fsSL https://riftor.dev/install.sh | sh -s -- --version v1.14.0
curl -fsSL https://riftor.dev/install.sh | sh -s -- --full
```

Releases older than this installer can't pre-install Chromium. With `--full` they install normally and Riftor offers the Chromium download the first time an agent uses the browser.

## Homebrew

Riftor's repository is also a Homebrew tap:

```sh
brew tap amanverasia/riftor https://github.com/amanverasia/riftor
brew install amanverasia/riftor/riftor
```

Use the full name. Homebrew only installs formulas from a tap that you trust, and giving the full name counts as trust. The formula is updated a little after each release.

## Release binaries

Download the tarball for your platform from the [GitHub releases page](https://github.com/amanverasia/riftor/releases). The assets are named `riftor-darwin-arm64.tar.gz`, `riftor-darwin-x64.tar.gz`, `riftor-linux-arm64.tar.gz` and `riftor-linux-x64.tar.gz`. Verify the tarball against `SHA256SUMS.txt` from the same release. Each tarball holds the `riftor` binary, `riftor-extension.mjs` and a `web-dist` folder.

The binary finds its extension and Web UI next to itself. To point it elsewhere, set `RIFTOR_EXTENSION_PATH` and `RIFTOR_WEB_DIST`.

## Node or Bun installer script

The repository also carries a zero-dependency installer that installs the same files as the shell installer. It has no profile prompt or `--full` option; run `riftor browser install` afterwards if you want Chromium set up in advance. Clone the repository first, then run the script from inside the checkout:

```sh
git clone https://github.com/amanverasia/riftor.git
cd riftor
bun scripts/riftor-install.mjs   # or: node scripts/riftor-install.mjs
```

## From source

You need [Bun](https://bun.sh) 1.4.2 or newer for a source checkout.

```sh
git clone https://github.com/amanverasia/riftor.git
cd riftor
bun install
bun run build
bun run riftor start
```

To package your own standalone binaries, run `bun run build:binary`. For development with live reload, `bun run dev` runs the server and the Vite web UI together.

To upgrade that checkout later, run `bun run riftor update` from inside it (or pass `--dir`). A source checkout never puts `riftor` on your `PATH`, and a bare `riftor` from a standalone install would update that install instead of the checkout you are standing in. It fast-forwards the branch from its upstream, runs `bun install` and rebuilds the extension bundle and Web UI. `bun run riftor start` also runs this check automatically before boot and relaunches with the new code; disable it with `--no-auto-update` or `RIFTOR_AUTO_UPDATE=0`. Use `bun run riftor update --check` to see whether commits are waiting first.

## Upgrading

Run `riftor update` whichever way you installed. Installer and release-binary installs download and verify the latest release and swap it in place. Homebrew installs upgrade through `brew`. Source checkouts pull and rebuild with `bun run riftor update` from inside the checkout. Use `riftor update --check` (or `bun run riftor update --check` from a checkout) to see whether an update is waiting. Versions before 1.8.0 can't update standalone installs this way, so re-run the installer once to get onto a newer one.

## Check the install

```sh
riftor --version
riftor doctor
```

[`riftor doctor`](/reference/cli/#riftor-doctor) checks your config file, the Web UI bundle, port availability, Tailscale and the evidence chain, and exits non-zero if anything fails.
