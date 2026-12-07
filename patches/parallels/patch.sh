#!/bin/sh
# patch.sh — kill the "Parallels Desktop Update" prompt window.
#
# Patches two functions in the arm64 slice of
#   <app>/Contents/Frameworks/libPrlGui.3.dylib
# so they return 0 without doing anything (mov w0,#0; ret):
#   CAppUpdateWorker::isTimeToCheckForUpdates  — the timer auto-check gate
#   CAppUpdateWorker::installPendingUpdate     — the single funnel to the dialog
# After that no update prompt can appear from any path (startup check, timer,
# pending-install, 10-minute reminder). Manual "Check for Updates" still
# queries the server but shows no window.
#
# Usage:
#   patch.sh                 patch the installed app (may ask for admin password)
#   patch.sh --check         report state only, change nothing
#   patch.sh --restore       restore the backup dylib and re-sign
#   patch.sh --app PATH      use a different app bundle
#
# The byte patterns are pinned to Parallels Desktop 27.0.0 (58597). On a
# mismatch the script prints the actual bytes and exits — see README.md
# "Re-patching after an update" for how to find the new addresses.
#
# Env: PRL_APP (app bundle, default /Applications/Parallels Desktop.app),
#      PRL_BACKUP_DIR (default ~/.local/state/parallels-patch)
set -eu

APP="${PRL_APP:-/Applications/Parallels Desktop.app}"
BACKUP_DIR="${PRL_BACKUP_DIR:-$HOME/.local/state/parallels-patch}"
MODE=patch

while [ $# -gt 0 ]; do
	case "$1" in
	--check) MODE=check ;;
	--restore) MODE=restore ;;
	--app)
		shift
		APP="$1"
		;;
	-h | --help)
		awk 'NR>1 && /^#/{sub(/^# ?/,"");print;next} NR>1{exit}' "$0"
		exit 0
		;;
	*)
		echo "unknown argument: $1" >&2
		exit 2
		;;
	esac
	shift
done

DYLIB="$APP/Contents/Frameworks/libPrlGui.3.dylib"
[ -f "$DYLIB" ] || {
	echo "no dylib at $DYLIB" >&2
	exit 1
}

VER="$(defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo unknown)-$(defaults read "$APP/Contents/Info.plist" CFBundleVersion 2>/dev/null || echo 0)"
BACKUP="$BACKUP_DIR/libPrlGui.3.dylib.bak-$VER"

# Shared python: parses the fat header, finds the arm64 slice, maps VA -> file
# offset through the segment table, and either reports state ("inspect") or
# writes a fully patched copy ("make-patched" <dst>).
py() {
	python3 - "$@" <<'PYEOF'
import struct, sys

MODE = sys.argv[1]
DYLIB = sys.argv[2]
DST = sys.argv[3] if len(sys.argv) > 3 else None

# VA (== file offset in the thin slice) of the two functions, original 8 bytes,
# replacement (mov w0,#0; ret). Pinned to PD 27.0.0 (58597).
PATCHES = [
    (0x101E94, bytes.fromhex("FF0302D1F44F06A9"), bytes.fromhex("00008052C0035FD6"),
     "CAppUpdateWorker::isTimeToCheckForUpdates"),
    (0x102E08, bytes.fromhex("FF4305D1FC6F0FA9"), bytes.fromhex("00008052C0035FD6"),
     "CAppUpdateWorker::installPendingUpdate"),
]

data = bytearray(open(DYLIB, "rb").read())

# Locate the arm64 slice inside the fat file.
magic = struct.unpack_from(">I", data, 0)[0]
if magic == 0xCAFEBABE:
    nfat = struct.unpack_from(">I", data, 4)[0]
    slice_off = None
    for i in range(nfat):
        cputype, _sub, off, _size, _align = struct.unpack_from(">5I", data, 8 + 20 * i)
        if cputype == 0x0100000C:  # CPU_TYPE_ARM64
            slice_off = off
    if slice_off is None:
        sys.exit("no arm64 slice in fat binary")
elif struct.unpack_from("<I", data, 0)[0] == 0xFEEDFACF:  # MH_MAGIC_64, thin arm64
    slice_off = 0
else:
    sys.exit(f"unexpected mach header magic {magic:#x}")

# VA -> file offset via the arm64 slice segment table.
base = slice_off
ncmds = struct.unpack_from("<I", data, base + 16)[0]
pos = base + 32
for _ in range(ncmds):
    cmd, cmdsize = struct.unpack_from("<II", data, pos)
    if cmd == 0x19:  # LC_SEGMENT_64
        _segname, vmaddr, vmsize, fileoff = struct.unpack_from("<16sQQQ", data, pos + 8)
        globals().setdefault("_segs", []).append((vmaddr, vmsize, fileoff))
    pos += cmdsize

def va2off(va):
    for vmaddr, vmsize, fileoff in _segs:
        if vmaddr <= va < vmaddr + vmsize:
            return base + (va - vmaddr + fileoff)
    sys.exit(f"VA {va:#x} outside any segment")

state = []
for va, old, new, name in PATCHES:
    off = va2off(va)
    cur = bytes(data[off:off + len(old)])
    if cur == new:
        st = "PATCHED"
    elif cur == old:
        st = "UNPATCHED"
    else:
        st = f"UNKNOWN (actual {cur.hex(' ').upper()})"
    state.append((off, old, new, name, st))
    print(f"{name} @ {va:#x} (file {off:#x}): {st}")

if MODE == "inspect":
    sys.exit(0)

if all(st in ("PATCHED",) for *_, st in state):
    print("already patched, nothing to do")
    sys.exit(0)

if any(st.startswith("UNKNOWN") for *_, st in state):
    sys.exit("byte mismatch — addresses moved, see README.md 'Re-patching'")

for off, _old, new, _name, st in state:
    if st == "UNPATCHED":
        data[off:off + 8] = new

open(DST, "wb").write(data)
print(f"patched copy written to {DST}")
PYEOF
}

TMP="$(mktemp "${TMPDIR:-/tmp}/libPrlGui.3.patched.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

case "$MODE" in
check)
	py inspect "$DYLIB"
	;;
restore)
	[ -f "$BACKUP" ] || {
		echo "no backup at $BACKUP" >&2
		exit 1
	}
	if [ -w "$DYLIB" ]; then
		cp "$BACKUP" "$DYLIB"
	else
		osascript -e "do shell script \"cp '$BACKUP' '$DYLIB'\" with administrator privileges"
	fi
	codesign --force --sign - "$DYLIB"
	codesign -v "$DYLIB" && echo "restored + signed: $DYLIB"
	;;
patch)
	if pgrep -f "MacOS/prl_client_app" >/dev/null 2>&1; then
		echo "warning: Parallels Desktop is running — quit it first for a clean state" >&2
	fi
	py make-patched "$DYLIB" "$TMP" || exit 1
	[ -s "$TMP" ] || {
		echo "already patched"
		exit 0
	}
	mkdir -p "$BACKUP_DIR"
	if [ ! -f "$BACKUP" ]; then
		cp "$DYLIB" "$BACKUP"
		echo "original backed up to $BACKUP"
	fi
	if [ -w "$DYLIB" ]; then
		cp "$TMP" "$DYLIB"
		codesign --force --sign - "$DYLIB"
	else
		osascript -e "do shell script \"cp '$TMP' '$DYLIB' && codesign --force --sign - '$DYLIB'\" with administrator privileges"
	fi
	codesign -v "$DYLIB" && echo "signed ok"
	py inspect "$DYLIB"
	;;
esac