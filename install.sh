#!/bin/sh
set -eu

REPO="${RIFTOR_REPO:-amanverasia/riftor}"
VERSION="${RIFTOR_VERSION:-}"
INSTALL_DIR="${RIFTOR_INSTALL_DIR:-${HOME}/.local/share/riftor}"
BIN_DIR="${RIFTOR_BIN_DIR:-${HOME}/.local/bin}"
BASE_URL="${RIFTOR_RELEASE_BASE_URL:-}"
PROFILE="${RIFTOR_INSTALL_PROFILE:-}"

TMP_DIR=""
STAGING_DIR=""
BACKUP_DIR=""
LOCK_DIR=""
LOCK_ACQUIRED=0

cleanup() {
  # Interrupted between moving the old install aside and moving the new one
  # in: put the old install back rather than leaving none (#327).
  if [ -n "${BACKUP_DIR}" ] && [ -e "${BACKUP_DIR}" ]; then
    if [ ! -e "${INSTALL_DIR}" ] && [ ! -L "${INSTALL_DIR}" ]; then
      mv "${BACKUP_DIR}" "${INSTALL_DIR}" || true
    else
      printf 'Note: the previous install was kept at %s; move anything you need from it into %s manually.\n' "${BACKUP_DIR}" "${INSTALL_DIR}" >&2
    fi
  fi
  if [ -n "${TMP_DIR}" ] && [ -d "${TMP_DIR}" ]; then
    rm -rf "${TMP_DIR}"
  fi
  if [ -n "${STAGING_DIR}" ] && [ -d "${STAGING_DIR}" ]; then
    rm -rf "${STAGING_DIR}"
  fi
  if [ "${LOCK_ACQUIRED}" = "1" ] && [ -n "${LOCK_DIR}" ]; then
    rm -rf "${LOCK_DIR}"
  fi
}

trap cleanup EXIT INT TERM HUP

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

# Marker file installers write into a dedicated Riftor install directory (#327).
INSTALL_MARKER=".riftor-install"

# normalize_path <path>: absolute, no trailing slash, "." and ".." resolved
# lexically, so staging/backup siblings and wrapper paths are stable whatever
# form --install-dir was given in (relative, trailing slash, ...).
normalize_path() {
  case "$1" in
    /*) _np_path=$1 ;;
    *)  _np_path=$PWD/$1 ;;
  esac
  _np_out=""
  _np_old_ifs=$IFS
  IFS=/
  set -f
  # Intentional word splitting on "/" only (IFS above); globbing is off.
  # shellcheck disable=SC2086
  set -- $_np_path
  set +f
  IFS=$_np_old_ifs
  for _np_part in "$@"; do
    case "${_np_part}" in
      ""|.) ;;
      ..) _np_out=${_np_out%/*} ;;
      *)  _np_out="${_np_out}/${_np_part}" ;;
    esac
  done
  [ -n "${_np_out}" ] || _np_out="/"
  printf '%s' "${_np_out}"
}

# is_shared_dir <normalized-path>: directories shared with other programs are
# never a dedicated install dir, marker or not.
is_shared_dir() {
  case "$1" in
    /|/bin|/etc|/home|/opt|/sbin|/tmp|/Users|/usr|/usr/bin|/usr/local|/usr/local/bin|/usr/share|/var)
      return 0
      ;;
  esac
  if [ -n "${HOME:-}" ]; then
    _home=$(normalize_path "${HOME}")
    case "$1" in
      "${_home}"|"${_home}/.local"|"${_home}/.local/bin"|"${_home}/.local/share")
        return 0
        ;;
    esac
  fi
  return 1
}

# has_legacy_payload <dir>: installs from before the marker existed are
# recognised by the payload trio so they keep updating; the first install
# under the marker scheme writes the marker.
has_legacy_payload() {
  [ -f "$1/riftor" ] && [ -f "$1/riftor-extension.mjs" ] && [ -f "$1/web-dist/index.html" ]
}

# check_install_dir: refuse to replace anything that is not missing, empty,
# marked, or a legacy payload-trio install. Refused directories are untouched.
check_install_dir() {
  if is_shared_dir "${INSTALL_DIR}"; then
    fail "Refusing to replace ${INSTALL_DIR}: it is a shared directory, not a dedicated Riftor install directory. Point --install-dir at a directory dedicated to Riftor (default: \$HOME/.local/share/riftor)."
  fi
  if [ -L "${INSTALL_DIR}" ] && [ ! -d "${INSTALL_DIR}" ]; then
    fail "Refusing to replace ${INSTALL_DIR}: it exists and is not a directory."
  fi
  if [ -e "${INSTALL_DIR}" ] && [ ! -d "${INSTALL_DIR}" ]; then
    fail "Refusing to replace ${INSTALL_DIR}: it exists and is not a directory."
  fi
  if [ -d "${INSTALL_DIR}" ]; then
    if ! _entries=$(ls -A "${INSTALL_DIR}" 2>/dev/null); then
      fail "Refusing to replace ${INSTALL_DIR}: it cannot be read, so it cannot be verified as a dedicated Riftor install directory."
    fi
    if [ -z "${_entries}" ]; then
      return
    fi
    if [ -f "${INSTALL_DIR}/${INSTALL_MARKER}" ] || has_legacy_payload "${INSTALL_DIR}"; then
      return
    fi
    fail "Refusing to replace ${INSTALL_DIR}: it is not empty and has no ${INSTALL_MARKER} marker, so it does not look like a dedicated Riftor install directory. Point --install-dir at a new or empty directory, or at an existing Riftor install."
  fi
}

# preserve_unknown_files <backup> <install-dir>: move unknown extra files from
# the replaced install back into the new one. Payload files present in both
# stay replaced; directories present in both (e.g. web-dist) merge recursively.
# Runs in a subshell so recursion cannot clobber the caller's loop variables.
preserve_unknown_files() (
  _src=$1
  _dst=$2
  for _entry in "${_src}"/* "${_src}"/.[!.]* "${_src}"/..?*; do
    [ -e "${_entry}" ] || [ -L "${_entry}" ] || continue
    _name=${_entry##*/}
    [ "${_name}" = "${INSTALL_MARKER}" ] && continue
    if [ ! -e "${_dst}/${_name}" ] && [ ! -L "${_dst}/${_name}" ]; then
      mv "${_entry}" "${_dst}/${_name}" || exit 1
    elif [ -d "${_entry}" ] && [ ! -L "${_entry}" ] && [ -d "${_dst}/${_name}" ] && [ ! -L "${_dst}/${_name}" ]; then
      preserve_unknown_files "${_entry}" "${_dst}/${_name}" || exit 1
    fi
  done
)

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install the standalone Riftor binary, extension bundle, and Web UI assets.

Options:
  --version <tag>       Release tag or version to install (default: latest release)
  --install-dir <dir>   Dedicated install directory (default: $HOME/.local/share/riftor);
                        must be new, empty, or an existing Riftor install
  --bin-dir <dir>       Wrapper binary directory (default: $HOME/.local/bin)
  --base-url <url>      Custom release base URL containing SHA256SUMS.txt and tarballs
  --repo <owner/repo>   GitHub repository slug (default: amanverasia/riftor)
  --minimal             Install Riftor only (default when not run interactively)
  --full                Also set up headless Chromium for the Riftor Browser
  -h, --help            Show this help message

When run from a terminal without --minimal or --full, the installer asks
which profile you want.

Environment overrides:
  RIFTOR_VERSION, RIFTOR_INSTALL_DIR, RIFTOR_BIN_DIR,
  RIFTOR_RELEASE_BASE_URL, RIFTOR_REPO,
  RIFTOR_INSTALL_PROFILE (minimal or full)
EOF
}

require_value() {
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then
    fail "Missing value for option $1"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --version)
      require_value "$@"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#--version=}"
      [ -n "${VERSION}" ] || fail "Missing value for option --version"
      shift
      ;;
    --install-dir)
      require_value "$@"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --install-dir=*)
      INSTALL_DIR="${1#--install-dir=}"
      [ -n "${INSTALL_DIR}" ] || fail "Missing value for option --install-dir"
      shift
      ;;
    --bin-dir)
      require_value "$@"
      BIN_DIR="$2"
      shift 2
      ;;
    --bin-dir=*)
      BIN_DIR="${1#--bin-dir=}"
      [ -n "${BIN_DIR}" ] || fail "Missing value for option --bin-dir"
      shift
      ;;
    --base-url)
      require_value "$@"
      BASE_URL="$2"
      shift 2
      ;;
    --base-url=*)
      BASE_URL="${1#--base-url=}"
      [ -n "${BASE_URL}" ] || fail "Missing value for option --base-url"
      shift
      ;;
    --repo)
      require_value "$@"
      REPO="$2"
      shift 2
      ;;
    --repo=*)
      REPO="${1#--repo=}"
      [ -n "${REPO}" ] || fail "Missing value for option --repo"
      shift
      ;;
    --minimal)
      PROFILE="minimal"
      shift
      ;;
    --full)
      PROFILE="full"
      shift
      ;;
    *)
      fail "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

case "${PROFILE}" in
  ""|minimal|full) ;;
  *) fail "Invalid install profile: ${PROFILE} (expected minimal or full)" ;;
esac

[ -n "${INSTALL_DIR}" ] || fail "Refusing invalid --install-dir: ${INSTALL_DIR}"
INSTALL_DIR=$(normalize_path "${INSTALL_DIR}")
# A symlinked install dir is checked (and replaced) at its real location.
if [ -L "${INSTALL_DIR}" ] && [ -d "${INSTALL_DIR}" ]; then
  INSTALL_DIR=$(cd "${INSTALL_DIR}" && pwd -P)
fi
# Refuse a shared/unmarked directory before downloading anything (#327).
check_install_dir

[ -n "${BIN_DIR}" ] || fail "Refusing invalid --bin-dir: ${BIN_DIR}"
BIN_DIR=$(normalize_path "${BIN_DIR}")
case "${BIN_DIR}" in
  "/")
    fail "Refusing invalid --bin-dir: ${BIN_DIR}"
    ;;
esac

UNAME_OS=$(uname -s)
case "${UNAME_OS}" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)      fail "Unsupported operating system: ${UNAME_OS} (supported: Darwin, Linux)" ;;
esac

UNAME_ARCH=$(uname -m)
case "${UNAME_ARCH}" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *)             fail "Unsupported CPU architecture: ${UNAME_ARCH} (supported: arm64/aarch64, x86_64/amd64)" ;;
esac

if command -v curl >/dev/null 2>&1; then
  DOWNLOADER="curl"
elif command -v wget >/dev/null 2>&1; then
  DOWNLOADER="wget"
else
  fail "Neither curl nor wget is available"
fi

command -v tar >/dev/null 2>&1 || fail "tar is required but not installed"

if command -v sha256sum >/dev/null 2>&1; then
  HASH_TOOL="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  HASH_TOOL="shasum"
else
  fail "Neither sha256sum nor shasum is installed to verify download integrity"
fi

# Show a progress bar only when a person is watching stderr. Piped and CI
# output stays quiet.
SHOW_PROGRESS=0
if [ -t 2 ]; then
  SHOW_PROGRESS=1
fi

WGET_PROGRESS=0
if [ "${DOWNLOADER}" = "wget" ] && [ "${SHOW_PROGRESS}" = "1" ]; then
  # BusyBox wget has no --show-progress.
  if wget --help 2>&1 | grep -q -- '--show-progress'; then
    WGET_PROGRESS=1
  fi
fi

# fetch_file <url> <dest> [progress]
fetch_file() {
  src_url="$1"
  dest_path="$2"
  want_progress="${3:-}"
  if [ "${DOWNLOADER}" = "curl" ]; then
    set -- --retry 2 --retry-max-time 10 --connect-timeout 15 --speed-limit 1 --speed-time 20
    if [ -n "${want_progress}" ] && [ "${SHOW_PROGRESS}" = "1" ]; then
      curl -fL "$@" --progress-bar -H "User-Agent: riftor-installer" "$src_url" -o "$dest_path"
    else
      curl -fsSL "$@" -H "User-Agent: riftor-installer" "$src_url" -o "$dest_path"
    fi
  else
    set -- -q -T 20
    # BusyBox wget has no --tries, and only tries once.
    if wget --help 2>&1 | grep -q -- '--tries'; then
      set -- "$@" --tries=3
    fi
    if [ -n "${want_progress}" ] && [ "${WGET_PROGRESS}" = "1" ]; then
      set -- "$@" --show-progress
    fi
    wget "$@" -O "$dest_path" --header="User-Agent: riftor-installer" "$src_url"
  fi
}

# download_file <url> <dest> [progress]
# GitHub's download server has several addresses, and on some networks not all of
# them work. A new attempt usually gets another one. curl --retry only helps after
# errors of the server, and --retry-all-errors needs curl 7.71.
download_file() {
  attempt=1
  while :; do
    status=0
    fetch_file "$@" || status=$?
    case "${DOWNLOADER}:${status}" in
      *:0) return 0 ;;
      # The name of the server is unknown, or the server said no.
      curl:6|curl:22|wget:8) return 1 ;;
    esac
    [ "${attempt}" -lt 5 ] || return 1
    attempt=$((attempt + 1))
    printf '  The download failed. Trying again (%s of 5)\n' "${attempt}" >&2
    sleep 1
  done
}

step() {
  printf '\n[%s/%s] %s\n' "$1" "${TOTAL_STEPS}" "$2"
}

# Ask for a profile only when a person is at a terminal. Under `curl | sh`
# stdin is the script, so read the answer from /dev/tty. Tests and CI run
# without a terminal and never block here.
choose_profile() {
  if [ -n "${PROFILE}" ]; then
    return
  fi
  PROFILE="minimal"
  if [ -n "${CI:-}" ] || [ ! -t 1 ]; then
    return
  fi
  if ! { : </dev/tty; } 2>/dev/null; then
    return
  fi
  printf '\nChoose an install profile:\n'
  printf '  1) Minimal  Riftor CLI, control plane and Web UI\n'
  printf '  2) Full     Minimal + headless Chromium for the Riftor Browser (about 100 MB more)\n'
  while :; do
    printf 'Profile [1]: '
    answer=""
    if ! IFS= read -r answer </dev/tty; then
      # EOF: use a final unterminated answer if there is one.
      printf '\n'
      [ -n "${answer}" ] || return
    fi
    case "${answer}" in
      ""|1|m|M|minimal) PROFILE="minimal"; return ;;
      2|f|F|full)       PROFILE="full"; return ;;
      *)                printf 'Enter 1 or 2.\n' ;;
    esac
  done
}

compute_sha256() {
  target_file="$1"
  if [ "${HASH_TOOL}" = "sha256sum" ]; then
    sha256sum "$target_file" | awk '{print tolower($1)}'
  else
    shasum -a 256 "$target_file" | awk '{print tolower($1)}'
  fi
}

quote_sh() {
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
}

if [ -n "${BASE_URL}" ]; then
  RELEASE_BASE_URL="${BASE_URL%/}"
else
  if [ -z "${VERSION}" ]; then
    # GitHub redirects releases/latest/download/<asset> to the newest release's asset.
    # This avoids api.github.com, whose unauthenticated limit (60 requests/hour per IP)
    # made installs fail with HTTP 403. If a release lands between the two downloads,
    # the checksum check below fails closed.
    RELEASE_BASE_URL="https://github.com/${REPO}/releases/latest/download"
  else
    case "${VERSION}" in
      *[!A-Za-z0-9._+-]*)
        fail "Invalid release version tag: ${VERSION}"
        ;;
    esac

    case "${VERSION}" in
      v*) TAG="${VERSION}" ;;
      *)  TAG="v${VERSION}" ;;
    esac
    RELEASE_BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  fi
fi

ARCHIVE_STEM="riftor-${OS}-${ARCH}"
ARCHIVE_NAME="${ARCHIVE_STEM}.tar.gz"
ARCHIVE_URL="${RELEASE_BASE_URL}/${ARCHIVE_NAME}"
SUMS_URL="${RELEASE_BASE_URL}/SHA256SUMS.txt"

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/riftor-install.XXXXXX")
SUMS_FILE="${TMP_DIR}/SHA256SUMS.txt"
ARCHIVE_FILE="${TMP_DIR}/${ARCHIVE_NAME}"
EXTRACT_DIR="${TMP_DIR}/extract"

printf 'Installing Riftor (%s-%s)\n' "${OS}" "${ARCH}"

choose_profile

if [ "${PROFILE}" = "full" ]; then
  TOTAL_STEPS=4
else
  TOTAL_STEPS=3
fi
printf 'Profile: %s\n' "${PROFILE}"

step 1 "Downloading"
printf '  Checksums: %s\n' "${SUMS_URL}"
printf '  Archive:   %s\n' "${ARCHIVE_URL}"

download_file "${SUMS_URL}" "${SUMS_FILE}" || fail "Failed to download ${SUMS_URL}"
download_file "${ARCHIVE_URL}" "${ARCHIVE_FILE}" progress || fail "Failed to download ${ARCHIVE_URL}"

step 2 "Verifying"

EXPECTED_SHA=$(tr -d '\r' < "${SUMS_FILE}" | awk -v target="${ARCHIVE_NAME}" '
  /^[[:space:]]*(#|$)/ { next }
  {
    hash = tolower($1)
    name = $2
    sub(/^\*/, "", name)
    sub(/^\.\//, "", name)
    n = split(name, parts, "/")
    base = parts[n]
    if (base == target) {
      print hash
      exit
    }
  }
')

if [ -z "${EXPECTED_SHA}" ]; then
  fail "Checksum entry for ${ARCHIVE_NAME} not found in SHA256SUMS.txt"
fi

if ! printf '%s' "${EXPECTED_SHA}" | grep -Eq '^[0-9a-f]{64}$'; then
  fail "Invalid SHA-256 checksum for ${ARCHIVE_NAME} in SHA256SUMS.txt: ${EXPECTED_SHA}"
fi

ACTUAL_SHA=$(compute_sha256 "${ARCHIVE_FILE}")
if [ "${ACTUAL_SHA}" != "${EXPECTED_SHA}" ]; then
  fail "SHA-256 checksum mismatch for ${ARCHIVE_NAME}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}"
fi

printf '  SHA-256:   %s (verified)\n' "${ACTUAL_SHA}"

step 3 "Installing"
mkdir -p "${EXTRACT_DIR}"
tar -xzf "${ARCHIVE_FILE}" -C "${EXTRACT_DIR}" || fail "Failed to extract ${ARCHIVE_NAME}"

if [ -f "${EXTRACT_DIR}/${ARCHIVE_STEM}/riftor" ]; then
  PAYLOAD_DIR="${EXTRACT_DIR}/${ARCHIVE_STEM}"
elif [ -f "${EXTRACT_DIR}/riftor" ]; then
  PAYLOAD_DIR="${EXTRACT_DIR}"
else
  fail "Extracted archive does not contain a riftor binary"
fi

[ -f "${PAYLOAD_DIR}/riftor" ] || fail "Missing riftor binary in extracted archive"
[ -f "${PAYLOAD_DIR}/riftor-extension.mjs" ] || fail "Missing riftor-extension.mjs in extracted archive"
[ -f "${PAYLOAD_DIR}/web-dist/index.html" ] || fail "Missing web-dist/index.html in extracted archive"

INSTALL_PARENT=$(dirname "${INSTALL_DIR}")
mkdir -p "${INSTALL_PARENT}" "${BIN_DIR}"

# Install lock (a sibling directory, created atomically) so two installers or
# updaters cannot swap the same install dir at once. A lock left by a killed
# process blocks with a message naming it, rather than being silently broken.
LOCK_DIR="${INSTALL_DIR}.lock"
if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  fail "Another Riftor install or update appears to be in progress (lock: ${LOCK_DIR}). If none is running, remove that directory and retry."
fi
LOCK_ACQUIRED=1
printf '%s\n' "$$" > "${LOCK_DIR}/pid" || true

# Staging and backup are siblings of the normalized install dir.
STAGING_DIR="${INSTALL_DIR}.tmp.$$"
rm -rf "${STAGING_DIR}"
mkdir -p "${STAGING_DIR}"

cp "${PAYLOAD_DIR}/riftor" "${STAGING_DIR}/riftor"
cp "${PAYLOAD_DIR}/riftor-extension.mjs" "${STAGING_DIR}/riftor-extension.mjs"
cp -R "${PAYLOAD_DIR}/web-dist" "${STAGING_DIR}/web-dist"
chmod 0755 "${STAGING_DIR}/riftor"
printf 'This directory is a dedicated Riftor install directory.\nInstallers and riftor update replace the Riftor payload here and preserve other files.\n' > "${STAGING_DIR}/${INSTALL_MARKER}"

# Re-check under the lock: the directory may have changed while downloading.
check_install_dir

if [ -e "${INSTALL_DIR}" ] || [ -L "${INSTALL_DIR}" ]; then
  BACKUP_DIR="${INSTALL_DIR}.bak.$$"
  rm -rf "${BACKUP_DIR}"
  mv "${INSTALL_DIR}" "${BACKUP_DIR}"
fi

if ! mv "${STAGING_DIR}" "${INSTALL_DIR}"; then
  if [ -n "${BACKUP_DIR}" ] && [ -e "${BACKUP_DIR}" ] && [ ! -e "${INSTALL_DIR}" ]; then
    mv "${BACKUP_DIR}" "${INSTALL_DIR}" || true
    BACKUP_DIR=""
  fi
  fail "Failed to move staged installation into ${INSTALL_DIR}"
fi
STAGING_DIR=""

if [ -n "${BACKUP_DIR}" ] && [ -e "${BACKUP_DIR}" ]; then
  if ! preserve_unknown_files "${BACKUP_DIR}" "${INSTALL_DIR}"; then
    fail "Riftor was installed, but some extra files could not be restored."
  fi
  rm -rf "${BACKUP_DIR}"
  BACKUP_DIR=""
fi

ESCAPED_INSTALL_DIR=$(quote_sh "${INSTALL_DIR}")
WRAPPER_TMP="${BIN_DIR}/.riftor.tmp.$$"
WRAPPER_PATH="${BIN_DIR}/riftor"

cat > "${WRAPPER_TMP}" <<EOF
#!/bin/sh
set -eu
export RIFTOR_EXTENSION_PATH='${ESCAPED_INSTALL_DIR}/riftor-extension.mjs'
export RIFTOR_WEB_DIST='${ESCAPED_INSTALL_DIR}/web-dist'
exec '${ESCAPED_INSTALL_DIR}/riftor' "\$@"
EOF

chmod 0755 "${WRAPPER_TMP}"
mv -f "${WRAPPER_TMP}" "${WRAPPER_PATH}"

printf '  Bundle:  %s\n' "${INSTALL_DIR}"
printf '  Wrapper: %s\n' "${WRAPPER_PATH}"

BROWSER_NOTE=""
if [ "${PROFILE}" = "full" ]; then
  step 4 "Setting up the Riftor Browser"
  # Releases before `riftor browser` fall back to the on-demand install
  # Mission Control already offers, so a missing subcommand is not fatal.
  # stdin is /dev/null: under `curl | sh` it is the rest of this script.
  if "${WRAPPER_PATH}" help </dev/null 2>/dev/null | grep -q 'riftor browser install'; then
    if ! "${WRAPPER_PATH}" browser install </dev/null; then
      if [ "${OS}" = "linux" ] && [ "${ARCH}" = "arm64" ]; then
        # Managed Chromium has no Linux arm64 build, so a retry can never
        # succeed; point at the system-browser route instead.
        BROWSER_NOTE="Chromium was not set up. Managed Chromium covers macOS and Linux x64 only, so on Linux arm64 install Chromium with your package manager or set RIFTOR_BROWSER_PATH to a Chromium binary."
      else
        BROWSER_NOTE="Chromium was not set up (see the error above). Riftor will offer to download it the first time an agent uses the browser, or run: riftor browser install"
      fi
    fi
  else
    BROWSER_NOTE="This release cannot pre-install Chromium. Riftor will offer to download it the first time an agent uses the browser."
  fi
fi

printf '\nRiftor installed successfully!\n'
if [ -n "${BROWSER_NOTE}" ]; then
  printf '\nNote: %s\n' "${BROWSER_NOTE}"
fi

if ! command -v omp >/dev/null 2>&1 && ! command -v pi >/dev/null 2>&1; then
  printf '\nNote: no agent CLI (omp or pi) found on PATH. Install and sign in to one\n'
  printf 'on each machine that will run sessions.\n'
fi

case ":${PATH:-}:" in
  *":${BIN_DIR}:"*)
    printf '\nRun riftor --help to get started.\n'
    ;;
  *)
    printf '\nNote: %s is not in your PATH.\n' "${BIN_DIR}"
    printf 'Add it to your shell profile:\n  export PATH="%s:%s"\n' "${BIN_DIR}" "\$PATH"
    ;;
esac
