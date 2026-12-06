#!/usr/bin/env bash
# Cross-build win/capslang for x86_64-pc-windows-msvc and optionally deploy it
# to a remote Windows host over SSH using win/install.ps1.
#
# Usage:
#   ./win/deploy.sh [options] [ssh-host]
#
# Options:
#   -b, --build-only   Build caps-lang.exe locally without deploying
#       --uninstall    Uninstall caps-lang on ssh-host (skips local build)
#   -h, --help         Show this help and exit
#
# Notes:
#   - Uses `rust-lld` as the x86_64-pc-windows-msvc linker when `lld` is not on PATH.
#   - Requires an x86_64-pc-windows-msvc Rust target and Windows SDK (e.g. ~/.xwin).

set -euo pipefail

WIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$WIN_DIR/capslang"
TARGET="x86_64-pc-windows-msvc"
BIN="$CRATE_DIR/target/$TARGET/release/caps-lang.exe"

BUILD_ONLY=0
UNINSTALL=0
HOST=""

usage() {
	sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

remote_temp_dir() {
	ssh "$1" 'powershell.exe -NoProfile -Command "[IO.Path]::GetTempPath()"' 2>/dev/null \
		| tr -d '\r' \
		| awk 'NF { line = $0 } END { print line }' \
		| sed 's|\\|/|g; s|/$||'
}

while [ $# -gt 0 ]; do
	case "$1" in
	-b | --build-only) BUILD_ONLY=1 ;;
	--uninstall) UNINSTALL=1 ;;
	-h | --help)
		usage
		exit 0
		;;
	-*)
		echo "deploy.sh: unknown option $1" >&2
		usage >&2
		exit 2
		;;
	*)
		if [ -n "$HOST" ]; then
			echo "deploy.sh: unexpected extra argument '$1'" >&2
			usage >&2
			exit 2
		fi
		HOST="$1"
		;;
	esac
	shift
done

if [ "$UNINSTALL" = 1 ]; then
	if [ -z "$HOST" ]; then
		echo "deploy.sh: --uninstall requires an ssh-host argument" >&2
		exit 2
	fi
	REMOTE_TEMP="$(remote_temp_dir "$HOST")"
	REMOTE_STAGE_SCP="$REMOTE_TEMP/toolbox-win-deploy"
	REMOTE_STAGE_WIN="${REMOTE_STAGE_SCP//\//\\}"
	echo "Uninstalling on $HOST..."
	ssh "$HOST" 'powershell.exe -NoProfile -Command -' <<EOF
New-Item -ItemType Directory -Path '$REMOTE_STAGE_WIN' -Force | Out-Null
EOF
	scp -q "$WIN_DIR/install.ps1" "$HOST:$REMOTE_STAGE_SCP/"
	ssh "$HOST" 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command -' <<EOF
& '$REMOTE_STAGE_WIN\install.ps1' -Uninstall
\$rc = \$LASTEXITCODE
Remove-Item -LiteralPath '$REMOTE_STAGE_WIN' -Recurse -Force -ErrorAction SilentlyContinue
exit \$rc
EOF
	exit 0
fi

if [ -z "${CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER:-}" ] && ! command -v lld >/dev/null 2>&1; then
	export CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER="rust-lld"
fi

echo "Building caps-lang ($TARGET, release)..."
cargo build --release --manifest-path "$CRATE_DIR/Cargo.toml" --target "$TARGET"
ls -lh "$BIN"

if [ "$BUILD_ONLY" = 1 ] || [ -z "$HOST" ]; then
	exit 0
fi

REMOTE_TEMP="$(remote_temp_dir "$HOST")"
REMOTE_STAGE_SCP="$REMOTE_TEMP/toolbox-win-deploy"
REMOTE_STAGE_WIN="${REMOTE_STAGE_SCP//\//\\}"

echo "Deploying to $HOST..."
ssh "$HOST" 'powershell.exe -NoProfile -Command -' <<EOF
New-Item -ItemType Directory -Path '$REMOTE_STAGE_WIN' -Force | Out-Null
EOF
scp -q "$BIN" "$WIN_DIR/install.ps1" "$HOST:$REMOTE_STAGE_SCP/"
ssh "$HOST" 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command -' <<EOF
& '$REMOTE_STAGE_WIN\install.ps1' -BinaryPath '$REMOTE_STAGE_WIN\caps-lang.exe'
\$rc = \$LASTEXITCODE
Remove-Item -LiteralPath '$REMOTE_STAGE_WIN' -Recurse -Force -ErrorAction SilentlyContinue
exit \$rc
EOF
