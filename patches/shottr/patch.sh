#!/bin/sh
# patch.sh — crack Shottr: unlock the licensed features and silence the
# purchase pitch shown on startup.
#
# Patches the arm64 slice of <app>/Contents/MacOS/Shottr:
#   1. the license predicate (tier != "0") always returns true, so every
#      "only available after license activation" feature is unlocked
#      (gradient backdrop, custom colors, S3 upload, add capture, ...);
#      it also short-circuits the startup intro decision, so the purchase
#      pitch never shows;
#   2. the version-change intro check returns false, so the intro overlay
#      never appears after an app update either;
#   3. the fallback intro overlay (hotkeys tip) is hidden too, so no intro
#      overlay is shown at startup at all.
# The license still "verifies" online in the background, but the gates no
# longer care what tier comes back.
#
# Usage:
#   patch.sh                 patch the installed app (may ask for admin password)
#   patch.sh --check         report state only, change nothing
#   patch.sh --restore       restore the backup binary and re-sign
#   patch.sh --app PATH      use a different app bundle
#
# The byte patterns are pinned to Shottr 1.10.0 (154). On a mismatch the
# script prints the actual bytes and exits — see README.md "Re-patching
# after an update" for how to find the new addresses.
#
# Env: SHOTTR_APP (app bundle, default /Applications/Shottr.app),
#      SHOTTR_BACKUP_DIR (default ~/.local/state/shottr-patch)
set -eu

APP="${SHOTTR_APP:-/Applications/Shottr.app}"
BACKUP_DIR="${SHOTTR_BACKUP_DIR:-$HOME/.local/state/shottr-patch}"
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

BIN="$APP/Contents/MacOS/Shottr"
[ -f "$BIN" ] || {
	echo "no binary at $BIN" >&2
	exit 1
}

VER="$(defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo unknown)-$(defaults read "$APP/Contents/Info.plist" CFBundleVersion 2>/dev/null || echo 0)"
BACKUP="$BACKUP_DIR/Shottr.bak-$VER"

# Shared python: parses the fat header, finds the arm64 slice, maps VA -> file
# offset through the segment table, and either reports state ("inspect") or
# writes a fully patched copy ("make-patched" <dst>).
py() {
	python3 - "$@" <<'PYEOF'
import struct, sys

MODE = sys.argv[1]
BIN = sys.argv[2]
DST = sys.argv[3] if len(sys.argv) > 3 else None

# VA of each site, original bytes, replacement. Pinned to Shottr 1.10.0 (154).
# mov w0,#1 = 20 00 80 52; mov w0,#0 = 00 00 80 52; mov w2,#0 = 02 00 80 52;
# mov w2,#1 = 22 00 80 52; ret = c0 03 5f d6.
PATCHES = [
    (0x1000E7B40, bytes.fromhex("FFC301D1F85F03A9"), bytes.fromhex("20008052C0035FD6"),
     "license predicate (tier != 0)"),
    (0x1000FF89C, bytes.fromhex("FFC301D1F85F03A9"), bytes.fromhex("00008052C0035FD6"),
     "version-changed intro check"),
    (0x100083AEC, bytes.fromhex("02008052"), bytes.fromhex("22008052"),
     "introStandard visibility (mov w2,#0 -> #1)"),
]

data = bytearray(open(BIN, "rb").read())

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
        data[off:off + len(new)] = new

open(DST, "wb").write(data)
print(f"patched copy written to {DST}")
PYEOF
}

TMP="$(mktemp "${TMPDIR:-/tmp}/Shottr.patched.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

case "$MODE" in
check)
	py inspect "$BIN"
	;;
restore)
	[ -f "$BACKUP" ] || {
		echo "no backup at $BACKUP" >&2
		exit 1
	}
	if [ -w "$BIN" ]; then
		cp "$BACKUP" "$BIN"
	else
		osascript -e "do shell script \"cp '$BACKUP' '$BIN'\" with administrator privileges"
	fi
	codesign --force --sign - "$BIN"
	codesign -v "$BIN" && echo "restored + signed: $BIN"
	;;
patch)
	if pgrep -x Shottr >/dev/null 2>&1; then
		echo "warning: Shottr is running — quit it first for a clean state" >&2
	fi
	py make-patched "$BIN" "$TMP" || exit 1
	[ -s "$TMP" ] || {
		echo "already patched"
		exit 0
	}
	mkdir -p "$BACKUP_DIR"
	if [ ! -f "$BACKUP" ]; then
		cp "$BIN" "$BACKUP"
		echo "original backed up to $BACKUP"
	fi
	if [ -w "$BIN" ]; then
		cp "$TMP" "$BIN"
		codesign --force --sign - "$BIN"
	else
		osascript -e "do shell script \"cp '$TMP' '$BIN' && codesign --force --sign - '$BIN'\" with administrator privileges"
	fi
	codesign -v "$BIN" && echo "signed ok"
	py inspect "$BIN"
	;;
esac