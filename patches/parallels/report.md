# RE report: Parallels Desktop update prompt

Provenance: extracted 2026-12-07 from the OpenCode session that patched
Parallels Desktop 27.0.0 (58597) — main session "Greeting"
(`ses_db6388025ffe00li5z8uJn9rOI`, 2026-12-06), RE subagent
`ses_db632f9c9fferQ2Snc0uxc03hq`. Static analysis (Ghidra/REA) of the arm64
slice of `libPrlGui.3.dylib` plus `prl_client_app`. Kept here so the patch in
this directory can be re-applied to a future Parallels update without redoing
the research. Addresses are for 27.0.0-58597 and will move between versions —
the anchors below (string/slot names, call structure) are what survive.

---

# libPrlGui.3.dylib (arm64 slice) + prl_client_app — update prompt analysis

**Target/offset convention:** analyzed the arm64 slice thinned with `lipo` (`/private/var/folders/6p/9p8n61ns4b38j0k_vffzzgt80000gn/T/opencode/prl/libPrlGui.3.arm64.dylib`, sha256 `57e1c87f…`). In that thin slice every segment has `fileoff == vmaddr`, so **file offset == VA** for all addresses below. (For the original fat file, add the arm64 slice's file offset.)

## The window

`CUpdateDialog` (dylib) is the "Parallels Desktop Update" window: title translate `"Software Update"` (renamed by parallels.qm), body `"A new version of ${APP_NAME} is available!"`, buttons `Skip This Version / OK / Remind Me Later / Install Update` (text-fill fn at `0x101034`). It is instantiated in exactly **two** places, both in `CTaskInstallProductUpdate`:
- `confirmUpdateDownload` @ `0xcaa94` (mode 0/2)
- `showUpdateDialog` @ `0xcb188` (mode 1, `QWidget::show()`, waits for subtask)

The simpler `CConfirmUpdateInstallationDialog` (`0xfd188…`, buttons incl. "Don't Install") is the other branch and is **not** your window (its text is "…is now available - you have …").

## Call chain (startup update check → window)

```
prl_client_app startup
 └─ CTaskStartApplication (exe, orchestrator task)
     ├─ subtask list (exe FUN_10016b04c): step 7 added only if
     │    UpgradeUtils::isNeedToInstallUpdateOnAppStart()==false;
     │    steps 4,8,10,0xf skipped when --skip-update-check (options bit 0x20)
     ├─ metahandler 2  → exe FUN_10016ff6c: if UpgradeUtils::isNeedToCheckUpdateOnAppStart()
     │                    (reads ProductUpdate/CheckUpdateOnStart, default FALSE, one-shot)
     │                    → set false → CAppUpdateLogic::checkForUpdates(2)
     ├─ metahandler 0x13 → exe FUN_10016ca08: creates CTaskSmartInstall (task id 0x63),
     │                    its method 5 = exe FUN_1001bef84: setOnAppStart(true),
     │                    connects updateCheckFinished/updateInstallFinished, then
     │                    CAppUpdateLogic::checkForUpdates  (bypasses isTimeToCheckForUpdates!)
     └─ metahandler 0x15 → exe FUN_10016cef0: setOnAppStart(true) +
                      CAppUpdateLogic::installPendingUpdate(true,false)   ← no server check,
                      uses update info saved from previous session

dylib side (both check paths converge):
CAppUpdateWorker::initialize (0x101d7c)          ← called from worker ctor via vtable[0x60]
 └ QTimer::singleShot(300000 ms, this, "onCheckForUpdatesTimerTimeout()")
    (3000 ms if UpgradeUtils::isDownloadingUpdateInBackground(); delay global @0x27c75c=300000)
CAppUpdateWorker::onCheckForUpdatesTimerTimeout (0x10245c)
 └ CAppUpdateWorker::isTimeToCheckForUpdates (0x101e94)   ← THE GATE
     reads QSettings "Application preferences/Check for updates" (int; default =
     vtable[0x70]=defaultUpdatePeriod()=1; 0 ⇒ never) and compares
     "User Preferences/Update/Last Checked On" vs period (1/2→days, 3→months).
     Your plist: setting=1, Last Checked On="" (invalid date ⇒ gate passes every start).
     NOTE: useCheckForUpdateTimer() (vtable[0x90], @0x101e8c) returns const 1, so the
     "Check on Application Start" branch is dead code.
 └ CAppUpdateWorker::checkForUpdates(2) (0x102670)
     └ CTaskCheckForProductUpdate (task id 0x3c) → updater subprocess
        → onCheckForUpdateFinished (0xc7f1c): parseUpdateInfo +
          UpgradeUtils::setUpdateAvailable(true)  [writes ProductUpdate/UpdateAvailable/27.0.0-58597]
CAppUpdateWorker::onTaskCheckForUpdatesFinished (0x102b90)
 └ skips if UpgradeUtils::isUpdateSkipped(version)  [ProductUpdate/SkippedUpdates/<ver>]
 └ CAppUpdateWorker::installPendingUpdate (0x102e08)
     └ CTaskInstallProductUpdate (task id 0x34) → confirmUpdateInstall (0xcab80)
         reads ProductUpdate/ConfirmInstall (default TRUE; your value=1 ⇒ proceed)
         → showUpdateDialog (0xcb188) → new CUpdateDialog → show()   ← YOUR WINDOW
Buttons: "Remind Me Later"→answer 1 / "Install Update"→2 / "Skip"→3
 → onConfirmUpdateInstallAnswered (0xcd154) → processConfirmUpdateInstallAnswer (0xcb2fc)
 → setUpdateSkipped(v, answer==3) + setNeedToInstallUpdateOnAppStart(...)
    [writes ProductUpdate/UpdateTypeToInstallOnStart, ConfirmInstall, UpdateFromVersion]
Re-trigger: worker ctor connects QTimer@+0x90 timeout()→installPendingUpdate();
startInstallReminder (0x102444) = timer->start(600000 ms) — re-shows pending dialog 10 min later.
Worker ctor also: CProductUpdateInfo::load() + isNeedToInstallUpdateOnAppStart(&pendingType)
 (reads ProductUpdate/UpdateTypeToInstallOnStart + UpdateFromVersion=="27.0.0-58597").
```

## Where "Check for updates" is read/written

- **Read (the gate):** `CAppUpdateWorker::isTimeToCheckForUpdates` @ `0x101e94` — `QSettings::value("Application preferences/Check for updates", default=1).toInt()`. Only caller: `onCheckForUpdatesTimerTimeout` @ `0x1025c8`. There is no `isCheckForUpdatesEnabled` in this dylib (that name exists only in prl_client_app strings/symbols).
- **Read (exe prefs UI):** prl_client_app `FUN_1001b68c8` reads the same key (checkbox state); `UpgradeUtils::isNeedToCheckUpdateOnAppStart` @ `0xfa004` reads `ProductUpdate/CheckUpdateOnStart` (called only from exe `FUN_10016ff6c`); `isNeedToInstallUpdateOnAppStart` @ `0xf9b3c` reads `ProductUpdate/UpdateTypeToInstallOnStart`+`UpdateFromVersion` (dylib worker ctor @0x101988; exe `FUN_10016b04c`, `FUN_1001153e8`, `FUN_100153ba4`, `FUN_1001bc518`).
- **Write:** exe prefs UI; dylib `UpgradeUtils::setNeedToInstallUpdateOnAppStart` @ `0xf9da4` (writes UpdateTypeToInstallOnStart/ConfirmInstall/UpdateFromVersion); `setUpdateAvailable` @ `0xfa7e8`; `setUpdateSkipped` @ `0xfa594`. `setNeedToCheckUpdateOnAppStart` @ `0xfa104` has **no caller setting it true** in either binary (only exe sets it false) — something external (updater helper) must set `CheckUpdateOnStart=true`.

## Patch candidates (dylib arm64 slice; file offset == VA)

`mov w0,#0` = `00 00 80 52`, `ret` = `c0 03 5f d6` (ARM64 LE).

1. `0x101e94` (file offset `0x101e94`) — `CAppUpdateWorker::isTimeToCheckForUpdates()` — the auto-check gate — original: `FF 03 02 D1 F4 4F 06 A9` → new: `00 00 80 52 C0 03 5F D6` — only caller is `onCheckForUpdatesTimerTimeout`, so the 5-min timer check never fires ⇒ no dialog from the timer path. Side effects: "Last Checked On" no longer refreshed (it is already "" in your plist); manual "Check for Updates…" still works. **Does not** stop the exe's CTaskSmartInstall / pending-install paths (they call `checkForUpdates`/`installPendingUpdate` directly).

2. `0x101d7c` (file offset `0x101d7c`) — `CAppUpdateWorker::initialize()` — arms the singleShot (called from worker ctor via vtable slot 0x60) — original: `FF 03 01 D1` → new: `C0 03 5F D6` (ret, 4 bytes) — timer never fires; strictly stronger than (1) for the timer path, also skips the `remove("Last Checked On")` when background download started (harmless). Same exe-path caveat.

3. `0x10245c` (file offset `0x10245c`) — `CAppUpdateWorker::onCheckForUpdatesTimerTimeout()` — timeout handler — original: `FF C3 01 D1` → new: `C0 03 5F D6` — equivalent to (2), timer fires but does nothing.

4. `0x102e08` (file offset `0x102e08`) — `CAppUpdateWorker::installPendingUpdate(bool,bool,bool)` — **single funnel to CTaskInstallProductUpdate → CUpdateDialog** — original: `FF 43 05 D1 FC 6F 0F A9` → new: `00 00 80 52 C0 03 5F D6` — returns 0 ("nothing pending") so **no dialog can ever appear from any path** (timer check, exe pending-install `FUN_10016cef0`, 10-min reminder timer). Side effects: check itself still runs (server hit, `UpdateAvailable` flag written); exe `FUN_10016cef0` takes its else-branch (a message/notify call `FUN_1001163c4(…,4,0)` + returns 0x3bfa) — verify that notify is benign; dylib `onTaskCheckForUpdatesFinished` ignores the result and still emits `updateCheckFinished(result, true)` → exe `onUpdateCheckFinished` returns immediately when `isOnAppStart()`. **Most complete single-point suppression.**

5. `0xcb188` (file offset `0xcb188`) — `CTaskInstallProductUpdate::showUpdateDialog()` — original: `FF 03 01 D1` → new: `00 00 80 52 C0 03 5F D6` — skips `new CUpdateDialog`+`show()`; returns 0 which callers treat as "handled/wait". Medium risk: task normally calls `setWaitForSubTaskCompletion()` + connects `finished(int)`; bypassing may leave the install task finishing early (install proceeds silently) — needs runtime check.

6. `0xcaa94` (file offset `0xcaa94`) — `CTaskInstallProductUpdate::confirmUpdateDownload()` — original: `FF C3 00 D1` → new: `00 00 80 52 C0 03 5F D6` — same idea for the download-confirm dialog variant; same state-machine caveat.

7. `0xfa004` (file offset `0xfa004`) — `UpgradeUtils::isNeedToCheckUpdateOnAppStart()` — original: `FF 83 01 D1` → new: `00 00 80 52 C0 03 5F D6` — kills the exe one-shot startup check (`FUN_10016ff6c`) permanently even if `ProductUpdate.CheckUpdateOnStart` gets set true externally. Already false by default in your plist (key absent).

**Recommended minimal combo:** (2) or (1) for the timer path **+** (4) if you also want the exe pending-install/reminder paths dead. If you patch only the dylib and still see a prompt, the remaining source is the exe's `CTaskSmartInstall` path (calls `checkForUpdates` directly, ungated) — that one can only be killed in the exe (e.g. NOP the `checkForUpdates` stub call in exe `FUN_1001bef84` @ `0x1001bf07c`, or make `CAppUpdateLogic::checkForUpdates` itself return early — note that stub `0x100730ca8` is shared by 7 exe call sites incl. the prefs "Check for Updates…" button).

## prl_client_app specifics (question 4)

- `--skip-update-check` is parsed (exe `FUN_1000fead4`, sets bit 0x20 in options word @ struct+0x58; options singleton via `DAT_101b39698`). It is consulted in `CTaskStartApplication`'s subtask builder (`FUN_10016b04c`): bit 5 gates adding steps 4/8/10/0xf. It does **not** gate the dylib timer or the `installPendingUpdate` metahandler.
- `CTaskProductUpdatePromo` (exe, task id 0x65, ctor @ `0x1001be790`-style factory sites `FUN_1001f4e14`/`FUN_100461474`/`FUN_1004624dc`/`FUN_1005534a0`) is the **product-promo** system (`ProductPromo.*` keys, `MacPromoWindow` webview, "day#15 trial Promo" fallback) — separate from the update dialog; the dylib's "TaskProductUpdatePromo" string (@0x37bd06) is just an entry in a task-name table.
- Patching **only the dylib** suppresses: the timer-driven prompt (candidates 1–3) and every dialog funnel (candidate 4). It does **not** suppress an exe-driven `checkForUpdates` from `CTaskSmartInstall` if that path is active in your scenario — but note that path also ends in dylib `worker::installPendingUpdate`, so **candidate (4) alone covers both binaries' dialog paths**.

## Unresolved gaps

- Which exe step actually launches `CTaskSmartInstall`/metahandlers 2/0x13/0x15 in a given session (the subtask-list entries 0,3,4,5,7,8,9,0xc,0xd,0xf,0x10,0x19 don't obviously map to those indices; dispatch is via qt_metacall and I did not fully resolve the step→method mapping).
- Exact behavior of exe `FUN_1001163c4`/`FUN_100115ec8` (the else-branch message when `installPendingUpdate` returns 0) — not decompiled; assumed benign notify/log.
- Whether `confirmUpdateInstallSimple` vs `showUpdateDialog` is taken depends on `CTaskInstallProductUpdate` fields 0x20/0x70/0x72/0x74 mapped from TaskParams (ctor @ `0xc9904`); for your flags (onAppStart=1, param_3=true → task[0x70]=1, task[0x74]=1) the gate `(0x20==1||0x72==1) && (0x70!=1 || (0x74&1)==0)` evaluates false ⇒ `showUpdateDialog` — consistent with your window — but I did not verify task[0x20] (update type) at runtime.
- Runtime confirmation (which path fires first on your machine) was not performed — static analysis only; `--skip-update-check` and candidate (4) should be validated by one launch each.
- The 0x3f7xxx "DATA xrefs" seen in both binaries are __LINKEDIT/code-signature noise, not real callers.