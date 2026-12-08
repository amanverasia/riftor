#!/bin/sh
set -eu

REPO="${RIFTOR_REPO:-amanverasia/riftor}"
VERSION="${RIFTOR_VERSION:-}"
INSTALL_DIR="${RIFTOR_INSTALL_DIR:-${HOME}/.local/share/riftor}"
BIN_DIR="${RIFTOR_BIN_DIR:-${HOME}/.local/bin}"
BASE_URL="${RIFTOR_RELEASE_BASE_URL:-}"

TMP_DIR=""
STAGING_DIR=""
BACKUP_DIR=""

cleanup() {
  if [ -n "${TMP_DIR}" ] && [ -d "${TMP_DIR}" ]; then
    rm -rf "${TMP_DIR}"
  fi
  if [ -n "${STAGING_DIR}" ] && [ -d "${STAGING_DIR}" ]; then
    rm -rf "${STAGING_DIR}"
  fi
}

trap cleanup EXIT INT TERM HUP

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install the standalone Riftor binary, extension bundle, and Web UI assets.

Options:
  --version <tag>       Release tag or version to install (default: latest release)
  --install-dir <dir>   Install directory (default: $HOME/.local/share/riftor)
  --bin-dir <dir>       Wrapper binary directory (default: $HOME/.local/bin)
  --base-url <url>      Custom release base URL containing SHA256SUMS.txt and tarballs
  --repo <owner/repo>   GitHub repository slug (default: amanverasia/riftor)
  -h, --help            Show this help message

Environment overrides:
  RIFTOR_VERSION, RIFTOR_INSTALL_DIR, RIFTOR_BIN_DIR,
  RIFTOR_RELEASE_BASE_URL, RIFTOR_REPO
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
    *)
      fail "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

case "${INSTALL_DIR}" in
  ""|"/")
    fail "Refusing invalid --install-dir: ${INSTALL_DIR}"
    ;;
esac

case "${BIN_DIR}" in
  ""|"/")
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

download_file() {
  src_url="$1"
  dest_path="$2"
  if [ "${DOWNLOADER}" = "curl" ]; then
    curl -fsSL -H "User-Agent: riftor-installer" "$src_url" -o "$dest_path"
  else
    wget -qO "$dest_path" --header="User-Agent: riftor-installer" "$src_url"
  fi
}

download_stdout() {
  src_url="$1"
  if [ "${DOWNLOADER}" = "curl" ]; then
    curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: riftor-installer" "$src_url"
  else
    wget -qO- --header="Accept: application/vnd.github+json" --header="User-Agent: riftor-installer" "$src_url"
  fi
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
    API_URL="https://api.github.com/repos/${REPO}/releases/latest"
    RELEASE_JSON=$(download_stdout "${API_URL}") || fail "Failed to query latest release from ${API_URL}"
    VERSION=$(printf '%s' "${RELEASE_JSON}" | tr '\r\n' '  ' | awk -F'"' '{
      for (i = 2; i < NF; i++) {
        if ($i == "tag_name" && $(i + 1) ~ /^[[:space:]]*:[[:space:]]*$/) {
          print $(i + 2)
          exit
        }
      }
    }')
    [ -n "${VERSION}" ] || fail "Could not determine latest release tag from ${API_URL}"
  fi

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

ARCHIVE_STEM="riftor-${OS}-${ARCH}"
ARCHIVE_NAME="${ARCHIVE_STEM}.tar.gz"
ARCHIVE_URL="${RELEASE_BASE_URL}/${ARCHIVE_NAME}"
SUMS_URL="${RELEASE_BASE_URL}/SHA256SUMS.txt"

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/riftor-install.XXXXXX")
SUMS_FILE="${TMP_DIR}/SHA256SUMS.txt"
ARCHIVE_FILE="${TMP_DIR}/${ARCHIVE_NAME}"
EXTRACT_DIR="${TMP_DIR}/extract"

printf 'Installing Riftor (%s-%s)...\n' "${OS}" "${ARCH}"
printf '  Checksums: %s\n' "${SUMS_URL}"
printf '  Archive:   %s\n' "${ARCHIVE_URL}"

download_file "${SUMS_URL}" "${SUMS_FILE}" || fail "Failed to download ${SUMS_URL}"
download_file "${ARCHIVE_URL}" "${ARCHIVE_FILE}" || fail "Failed to download ${ARCHIVE_URL}"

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

STAGING_DIR="${INSTALL_DIR}.tmp.$$"
rm -rf "${STAGING_DIR}"
mkdir -p "${STAGING_DIR}"

cp "${PAYLOAD_DIR}/riftor" "${STAGING_DIR}/riftor"
cp "${PAYLOAD_DIR}/riftor-extension.mjs" "${STAGING_DIR}/riftor-extension.mjs"
cp -R "${PAYLOAD_DIR}/web-dist" "${STAGING_DIR}/web-dist"
chmod 0755 "${STAGING_DIR}/riftor"

if [ -e "${INSTALL_DIR}" ] || [ -L "${INSTALL_DIR}" ]; then
  BACKUP_DIR="${INSTALL_DIR}.bak.$$"
  rm -rf "${BACKUP_DIR}"
  mv "${INSTALL_DIR}" "${BACKUP_DIR}"
fi

if ! mv "${STAGING_DIR}" "${INSTALL_DIR}"; then
  if [ -n "${BACKUP_DIR}" ] && [ -e "${BACKUP_DIR}" ]; then
    mv "${BACKUP_DIR}" "${INSTALL_DIR}" || true
  fi
  fail "Failed to move staged installation into ${INSTALL_DIR}"
fi
STAGING_DIR=""

if [ -n "${BACKUP_DIR}" ] && [ -e "${BACKUP_DIR}" ]; then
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

printf '\nRiftor installed successfully!\n'
printf '  Bundle:  %s\n' "${INSTALL_DIR}"
printf '  Wrapper: %s\n' "${WRAPPER_PATH}"

case ":${PATH:-}:" in
  *":${BIN_DIR}:"*)
    printf '\nRun riftor --help to get started.\n'
    ;;
  *)
    printf '\nNote: %s is not in your PATH.\n' "${BIN_DIR}"
    printf 'Add it to your shell profile:\n  export PATH="%s:%s"\n' "${BIN_DIR}" "\$PATH"
    ;;
esac
