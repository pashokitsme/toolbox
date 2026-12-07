# patches/shottr

Binary patch that cracks Shottr: unlocks the licensed features without a
license code and removes the intro overlay ("…Do you want to buy Shottr?")
that appears on every startup for a free install.

## What it does

Three patches in the **arm64 slice** of
`/Applications/Shottr.app/Contents/MacOS/Shottr` (fat binary: x86_64 +
arm64; the machine is arm64, only that slice matters):

| VA in arm64 slice | Site | Effect |
|---|---|---|
| `0x1000e7b40` | license predicate `tier != "0"` → `mov w0,#1; ret` | every "only available after license activation" feature is unlocked (gradient backdrop, custom colors, S3 upload, add capture); also short-circuits the intro decision so the purchase pitch never shows |
| `0x1000ff89c` | version-changed check → `mov w0,#0; ret` | the `introNewVersion` overlay never appears after app updates |
| `0x100083aec` | `mov w2,#0` → `mov w2,#1` (setHidden: arg for introStandard) | the fallback hotkeys-tip overlay is hidden too — no overlay at startup at all |

The license still verifies online in the background (tier string stored at
LicenseManager+0x90), but with the predicate patched the gates ignore it, so
nothing flips back. No license code, no keychain seeding, no defaults keys.

Side effects:

- Preferences → License still accepts a real code; activation still works.
- The seasonal `Announcer` promo window (date-bounded, e.g. Black Friday) is
  untouched — it only appears inside its date window.
- Telemetry still reports the real stored tier (0), not the spoofed one.

After patching, the binary is re-signed ad-hoc (`codesign --force --sign -`).
The app bundle is root-owned, so writing it asks for the admin password
(via `osascript … with administrator privileges`).

## Usage

```sh
./patch.sh            # patch the installed app
./patch.sh --check    # report state only: PATCHED / UNPATCHED / UNKNOWN
./patch.sh --restore  # restore the backup and re-sign
./patch.sh --app "/Applications/Shottr.app"
```

The original binary is backed up once per version to
`~/.local/state/shottr-patch/Shottr.bak-<version>-<build>`
(override with `SHOTTR_BACKUP_DIR`).

## Re-patching after an update

Shottr updates replace the binary, so the patch must be re-applied. Run
`./patch.sh --check` first:

- `PATCHED` — nothing to do.
- `UNPATCHED` — just run `./patch.sh`.
- `UNKNOWN (actual …)` — the addresses moved; re-derive them (below), then
  update the `PATCHES` constants in `patch.sh`.

How to find the new addresses (full analysis in `report.md`):

1. Thin the arm64 slice: `lipo -thin arm64 Shottr -output slice.dylib`.
2. License predicate — the function that compares the stored tier string
   against `"0"`; every "…only available after the license activation."
   alert path calls it. Its body starts with the usual Swift prologue
   `FF C3 01 D1 F8 5F 03 A9` (`sub sp,sp,#0x30; stp x24,x23,…`); find it via
   the gate strings or via `FUN_1000e7d6c` ("recheck due"), which calls it
   first and short-circuits. Replace with `mov w0,#1; ret`.
3. Version-changed check — called from `ViewController::viewDidLoad` right
   before the intro-overlay decision (`bl` + `tbz w0,#0`); same prologue.
   Replace with `mov w0,#0; ret`.
4. introStandard visibility — in `viewDidLoad`, the `setHidden:` call whose
   argument is `mov w2,#0` (`02 00 80 52`) for the middle overlay; change to
   `mov w2,#1` (`22 00 80 52`). Beware: `02 00 80 52` is `mov w2,#0`, not
   `mov w2,#2`; the hidden encoding is `22 00 80 52`.

Anchors that survive version bumps: strings `licensecode`,
`License is checked`, `setting-showIntro`, `everHidMainWindow`, the
"…only available after the license activation." alerts, verify URLs
`https://shottr-verify-license.blimps.workers.dev` /
`https://shottr.cc/licensing/verify.php`; symbols `Announcer::doCTA:`,
`ViewController::viewDidLoad`, `PrefLicenseViewController::tfLicense`.

The replacements are version-independent (return true/false/hide); only the
**offsets and original bytes** are pinned to the version they were recorded
for (1.10.0-154).

## Provenance

RE-analyzed 2026-12-07 (Ghidra/REA + Frida runtime checks) on Shottr
1.10.0 (154), macOS arm64. The full report is in `report.md`, so a future
agent can re-patch without redoing the research.