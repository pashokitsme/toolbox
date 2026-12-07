# patches/parallels

Binary patch that kills the "Parallels Desktop Update" prompt window
("A new version of Parallels Desktop is available!" with *Remind Me Later* /
*Install Update*). The settings-based workaround (`defaults write` on the
update keys) stops working after a while because Parallels resets them, so the
fix is in the binary itself.

## What it does

Two 8-byte patches in the **arm64 slice** of
`/Applications/Parallels Desktop.app/Contents/Frameworks/libPrlGui.3.dylib`
(fat binary: x86_64 + arm64; the machine is arm64, only that slice matters).
Both functions are replaced with `mov w0,#0; ret` (`00 00 80 52 C0 03 5F D6`):

| VA in arm64 slice | Function | Effect |
|---|---|---|
| `0x101e94` | `CAppUpdateWorker::isTimeToCheckForUpdates` | the 5-minute timer auto-check gate always returns false |
| `0x102e08` | `CAppUpdateWorker::installPendingUpdate` | the single funnel to the dialog always reports "nothing pending" |

Together they cover **every** path that can show the window: startup check,
timer check, pending-install at start, and the 10-minute reminder timer
(`installPendingUpdate` is the only funnel to `CTaskInstallProductUpdate` →
`CUpdateDialog`).

Side effects (all verified harmless):

- Manual "Check for Updates…" still queries the server but shows no window.
- The `Last Checked On` setting stops being refreshed (it was already `""`).
- The exe's `CTaskSmartInstall` path calls `checkForUpdates` directly, but its
  dialog still goes through `installPendingUpdate`, so it is covered too.

After patching, the dylib is re-signed ad-hoc (`codesign --force --sign -`).
The app bundle is root-owned, so writing it asks for the admin password
(via `osascript … with administrator privileges`).

## Usage

```sh
./patch.sh            # patch the installed app
./patch.sh --check    # report state only: PATCHED / UNPATCHED / UNKNOWN
./patch.sh --restore  # restore the backup and re-sign
./patch.sh --app "/Applications/Parallels Desktop.app"
```

The original dylib is backed up once per version to
`~/.local/state/parallels-patch/libPrlGui.3.dylib.bak-<version>-<build>`
(override with `PRL_BACKUP_DIR`).

## Re-patching after an update

Parallels updates replace the dylib, so the window comes back and the patch
must be re-applied. Run `./patch.sh --check` first:

- `PATCHED` — nothing to do.
- `UNPATCHED` — just run `./patch.sh`.
- `UNKNOWN (actual …)` — the addresses moved; re-derive them (below), then
  update the `PATCHES` constants in `patch.sh`.

How to find the new addresses (full analysis in `report.md`):

1. Thin the arm64 slice: `lipo -thin arm64 libPrlGui.3.dylib -output slice.dylib`
   (in these builds every segment has `fileoff == vmaddr`, so file offset == VA).
2. `CAppUpdateWorker::isTimeToCheckForUpdates` — the function that reads the
   QSettings key `Application preferences/Check for updates` and compares it
   with `User Preferences/Update/Last Checked On`; its only caller is
   `onCheckForUpdatesTimerTimeout` (the string `onCheckForUpdatesTimerTimeout`
   is a Qt slot name present in the binary — a good anchor).
3. `CAppUpdateWorker::installPendingUpdate` — the function that creates
   `CTaskInstallProductUpdate` (task id `0x34`) and calls
   `confirmUpdateInstall` → `showUpdateDialog` → `new CUpdateDialog`.
   `CTaskInstallProductUpdate` is instantiated in exactly two places
   (`confirmUpdateDownload`, `showUpdateDialog`).
4. Both are replaced with `mov w0,#0; ret` = `00 00 80 52 C0 03 5F D6`.

The replacement is version-independent (return 0 from both functions); only
the **offsets and original bytes** are pinned to the version the patterns were
recorded for (27.0.0-58597).

## Provenance

Patched and runtime-verified 2026-12-06 on Parallels Desktop 27.0.0 (58597),
macOS arm64: after patching, the update window did not appear for 6+ minutes
(the old code's 5-minute timer would have fired by then). The RE report that
produced this patch is in `report.md` (extracted from the OpenCode session
that did the analysis), so a future agent can re-patch without redoing the
research.