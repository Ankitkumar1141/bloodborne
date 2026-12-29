#!/usr/bin/env bash
# Install a released Bloodborne binary and verify its SHA-256 checksum.
#
# Usage:
#   scripts/install.sh [--version <tag>] [--dry-run] [--help]
#   curl -fsSL https://raw.githubusercontent.com/sxnzs/bloodborne/main/scripts/install.sh | bash
#
# Environment:
#   BLOODBORNE_INSTALL_DIR   Destination directory (default: $HOME/.local/bin)
set -euo pipefail

REPO="sxnzs/bloodborne"
INSTALL_DIR="${BLOODBORNE_INSTALL_DIR:-$HOME/.local/bin}"
VERSION=""
DRY_RUN=0

usage() {
	cat <<'EOF'
Usage: install.sh [--version <tag>] [--dry-run] [--help]

Install a released Bloodborne binary and verify its SHA-256 checksum.

Options:
  --version <tag>   Install a specific release tag (for example: v0.5.0)
  --dry-run         Print resolved platform, URLs, and destination without downloading
  -h, --help        Show this help text

Environment:
  BLOODBORNE_INSTALL_DIR   Destination directory (default: $HOME/.local/bin)
EOF
}

die() {
	echo "error: $*" >&2
	exit 1
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--version)
			[[ $# -ge 2 ]] || die "--version requires a release tag"
			VERSION="$2"
			shift 2
			;;
		--version=*)
			VERSION="${1#--version=}"
			[[ -n "$VERSION" ]] || die "--version requires a release tag"
			shift
			;;
		--dry-run)
			DRY_RUN=1
			shift
			;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			die "unknown option: $1 (run with --help for usage)"
			;;
	esac
done

# Normalize version tag if provided (accept 0.5.0 or v0.5.0).
if [[ -n "$VERSION" ]]; then
	if [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+.][0-9A-Za-z.+-]+)?$ ]]; then
		VERSION="v$VERSION"
	fi
	if [[ ! "$VERSION" =~ ^[A-Za-z0-9._+-]+$ ]]; then
		die "invalid release tag: $VERSION"
	fi
	BASE_URL="https://github.com/$REPO/releases/download/$VERSION"
	RELEASE_LABEL="$VERSION"
else
	BASE_URL="https://github.com/$REPO/releases/latest/download"
	RELEASE_LABEL="latest"
fi

# Detect platform.
raw_os="$(uname -s | tr '[:upper:]' '[:lower:]')"
raw_arch="$(uname -m | tr '[:upper:]' '[:lower:]')"

case "$raw_os" in
	linux)
		os="linux"
		;;
	darwin)
		os="macos"
		;;
	*)
		die "unsupported operating system: $raw_os (supported: linux, macos)"
		;;
esac

case "$raw_arch" in
	x86_64 | amd64)
		arch="x64"
		;;
	aarch64 | arm64)
		arch="arm64"
		;;
	*)
		die "unsupported architecture: $raw_arch (supported: x86_64/x64, aarch64/arm64)"
		;;
esac

if [[ "$os" == "macos" && "$arch" != "arm64" ]]; then
	die "unsupported macOS architecture: $raw_arch (only macOS arm64 is supported)"
fi

ARCHIVE="bloodborne-${os}-${arch}.tar.gz"
ARCHIVE_URL="${BASE_URL}/${ARCHIVE}"
SUMS_URL="${BASE_URL}/SHA256SUMS"
DEST="${INSTALL_DIR}/bloodborne"

checksum_tool=""
if command -v sha256sum >/dev/null 2>&1; then
	checksum_tool="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
	checksum_tool="shasum -a 256"
fi

if [[ "$DRY_RUN" == 1 ]]; then
	cat <<EOF
dry-run: no files will be downloaded or modified
  release:       $RELEASE_LABEL
  platform:      ${os}-${arch}
  archive:       $ARCHIVE
  archive url:   $ARCHIVE_URL
  checksums url: $SUMS_URL
  checksum tool: ${checksum_tool:-none found}
  install path:  $DEST
EOF
	exit 0
fi

command -v curl >/dev/null 2>&1 || die "curl is required to download Bloodborne"
command -v tar >/dev/null 2>&1 || die "tar is required to extract Bloodborne"
[[ -n "$checksum_tool" ]] || die "sha256sum or shasum is required to verify checksums"

tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/bloodborne-install.XXXXXX")"
trap 'rm -rf "$tmp_dir"' EXIT

echo "Downloading $ARCHIVE ($RELEASE_LABEL)..."
http_code="$(curl -sSL -w '%{http_code}' -o "$tmp_dir/$ARCHIVE" "$ARCHIVE_URL" || true)"
if [[ "$http_code" == "404" ]]; then
	if [[ "$os" == "macos" ]]; then
		die "no prebuilt asset ($ARCHIVE) is published for release '$RELEASE_LABEL' yet. Build from source (see README.md#build-from-source) or check https://github.com/$REPO/releases"
	fi
	die "release asset not found ($http_code): $ARCHIVE_URL"
fi
if [[ "$http_code" != "200" ]]; then
	die "failed to download $ARCHIVE_URL (HTTP ${http_code:-error})"
fi

echo "Downloading SHA256SUMS..."
sums_code="$(curl -sSL -w '%{http_code}' -o "$tmp_dir/SHA256SUMS" "$SUMS_URL" || true)"
if [[ "$sums_code" != "200" ]]; then
	die "failed to download $SUMS_URL (HTTP ${sums_code:-error})"
fi

# Verify strictly against the single matching checksum entry for this archive.
archive_re="${ARCHIVE//./\\.}"
sum_line="$(grep -E "^[0-9a-fA-F]{64}[[:space:]]+\*?${archive_re}$" "$tmp_dir/SHA256SUMS" || true)"
sum_count="$(printf '%s\n' "$sum_line" | sed '/^$/d' | wc -l | tr -d '[:space:]')"
[[ "$sum_count" == "1" ]] || die "expected exactly 1 checksum entry for $ARCHIVE in SHA256SUMS, found $sum_count"

echo "Verifying checksum..."
(
	cd "$tmp_dir"
	printf '%s\n' "$sum_line" | $checksum_tool -c -
)

tar -xzf "$tmp_dir/$ARCHIVE" -C "$tmp_dir"

extracted_bin=""
for candidate in "$tmp_dir"/bloodborne-*-"${os}-${arch}"/bloodborne "$tmp_dir/bloodborne"; do
	if [[ -f "$candidate" ]]; then
		extracted_bin="$candidate"
		break
	fi
done
[[ -n "$extracted_bin" ]] || die "archive did not contain the expected bloodborne binary"

mkdir -p "$INSTALL_DIR"
install -m 755 "$extracted_bin" "$DEST"
echo "Installed $DEST"

case ":${PATH}:" in
	*":${INSTALL_DIR}:"*)
		;;
	*)
		echo "note: $INSTALL_DIR is not on your PATH. Add it to run 'bloodborne' directly."
		;;
esac

echo "Run 'bloodborne doctor' to check runtime tools."
