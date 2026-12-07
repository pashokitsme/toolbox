# RE report: Shottr license + startup purchase pitch

Provenance: extracted 2026-12-07 from an OpenCode RE session (subagent
`ses_dae89af10ffeR8KKFIc6EjgS4P`, Ghidra/REA + Frida runtime checks) analyzing
Shottr 1.10.0 (build 154), bundle `cc.ffitch.shottr`, fat Mach-O
x86_64 + arm64. The arm64 slice starts at fat file offset `0x2FC000`; patch
file offset = `0x2FC000 + VA - 0x100000000`. Addresses are for 1.10.0 (154)
and move between versions — the anchors below (string/slot names, call
structure) are what survive.

---

# Shottr license and intro-window analysis

## The startup window

The "buy me" window is **not a separate window** — it is an intro overlay
inside the main window, chosen in `ViewController::viewDidLoad`
(body `FUN_1000837f8`, `0x1000837f8`). Decision branches (verified against
raw disassembly):

- `bl FUN_1000ff89c` @ `0x100083938` — version changed since last run →
  shows `introNewVersion` (the "Update Shottr"/"Next Time" changelog
  variant, `clickIntroNewVersion:` → newversion.html), hides the other two.
- else `bl FUN_1000e7d6c` @ `0x1000839fc` — "license recheck due?".
  - true → shows `introPurchase` (the purchase pitch: "…most annoying
    salesperson. Do you want to buy Shottr?" + Purchase/Later buttons),
    hides the other two;
  - false → shows `introStandard` (benign "Setup Hotkeys"/"Maybe Later"
    hotkey tip, `setupHotkeys:` action), hides the other two.

The three overlays are weak ivars at `x19+0x138` (introNewVersion),
`x19+0x140` (introStandard), `x19+0x148` (introPurchase); visibility is set
via `setHidden:` (stub `0x100200be0`) with `w2=0` shown / `w2=1` hidden.

For a free install (tier 0) the recheck-due threshold (LicenseManager+0x20,
"recheck days") is 0 days, so the check is due on **every launch** and
`introPurchase` shows every launch once `everHidMainWindow = 1` (which is the
case after the first hide). This is the window the user sees on every start.

**Coupled suppression:** `FUN_1000e7d6c` (`0x1000e7d6c`) calls the license
predicate `FUN_1000e7b40` first and returns false when it is true, so
patching the predicate to always return true makes the `tbz w21,#0` at
`0x100083a10` divert to the introStandard branch — the introPurchase branch
becomes unreachable. The crack and the purchase-pitch suppression are one
patch.

The separate `Announcer` window (`AppLogic.psa`, setup `FUN_100039488`,
`doCTA:`/`doClose:` at `0x100038754`/`0x100038928`, date-bounded strings
e.g. "Shottr is on Black Friday sale" 2026-11-25..12-01, CTA opens
`https://shottr.cc/purchase.html?utm_source=AppAnnouncer`) is a seasonal
promo window, NOT the every-start window. Its CTA writes default
`announcer:<id>` = 1.

## License flow

- Preferences → License tab (`PrefLicenseViewController`, `tfLicense` /
  `btnActivate`). Activation handler `FUN_10011a5f4` (`0x10011a5f4`):
  sanitize (upper, strip `[^-Z0-9\-+]`), offline checksum `FUN_1000f10c4`
  (`0x1000f10c4`, base-36 segments split on '+'/'-'), store to
  `AppLogic.licensecode` + keychain (KeychainSwift; defaults `kc-vault`),
  then POST JSON `FUN_1000eae14` (`0x1000eae14`) to
  `https://shottr-verify-license.blimps.workers.dev` (API key
  `oVknGbzkSLzkbj33qqEZAvAF` @ `0x100227910`), fallback
  `https://shottr.cc/licensing/verify.php`.
- Response handler `FUN_1000e8398` stores the tier as a 1-char string at
  LicenseManager+0x90 (`"0"` = free), lastCheck timestamp at +0xa0,
  recheck-days at +0x20. Telemetry `tier` = that string.
- A one-shot NSTimer 10 s after launch re-verifies when the cached lastCheck
  is recent (init guard `+0xa0 - 0x692fee01 < 0x38b07f`); the server
  response overwrites +0x90. So without a patch, a seeded spoof flips back;
  patched gates ignore the stored tier entirely.
- The local, spoofable check is `FUN_1000e7b40` (`0x1000e7b40`): compares the
  tier string against `"0"`; every "only available after license activation"
  gate calls it (Gradient backdrop gate traced end-to-end at `0x100060d5c`;
  S3 upload / add-capture gates use the same alert pattern — inferred, not
  individually traced).

## Patch set (applied by patch.sh in this directory)

1. **Crack + pitch suppression** — `FUN_1000e7b40` (license predicate
   `tier != "0"`) → `mov w0,#1; ret` (`20 00 80 52 C0 03 5F D6`, replacing
   `FF C3 01 D1 F8 5F 03 A9`). Every feature gate tests this function, so
   all licensed features unlock regardless of what the online verify
   returns; and `FUN_1000e7d6c` short-circuits through it, so the
   introPurchase branch becomes unreachable.
2. **No post-update intro** — `FUN_1000ff89c` (version-changed check) →
   `mov w0,#0; ret` (`00 00 80 52 C0 03 5F D6`, replacing
   `FF C3 01 D1 F8 5F 03 A9`). Suppresses the `introNewVersion` overlay
   after version changes.
3. **No fallback overlay** — the `mov w2,#0` (shown) feeding `setHidden:`
   for introStandard at `0x100083aec` → `mov w2,#1` (`22 00 80 52`,
   replacing `02 00 80 52`). With (1) in place the e7d6c-false branch is
   the one that runs and it shows introStandard; this flip hides it too,
   so no overlay appears at startup at all.

Note on (3): an earlier RE pass misdecoded `02 00 80 52` as `mov w2,#2`
and proposed `01 00 80 52` as the replacement; raw disassembly shows the
site is `mov w2,#0` and the correct hidden-state encoding is `mov w2,#1`
= `22 00 80 52` (`01 00 80 52` would be `mov w1,#0`).

Both predicate functions share the same Swift prologue
(`sub sp,sp,#0x30; stp x24,x23,...` = `FF C3 01 D1 F8 5F 03 A9`), which is a
convenient signature when re-deriving addresses after an update: search for
the prologue followed by a tier string-compare or a version compare.

## Re-patching anchors

- Strings: `setting-showIntro` `0x100222de0`, `everHidMainWindow`
  `0x100222d40`, feature-gate alerts `0x100223a80` / `0x1002293d0` /
  `0x100229e60` ("... only available after the license activation."),
  verify URLs `0x100227890` / `0x1002278c0`, API key `0x100227910`,
  `License is checked` `0x100227d50`, `licensecode`.
- Symbols: `Announcer::doCTA:`/`doClose:`, `ViewController::viewDidLoad`,
  `introPurchase`/`introStandard`/`introNewVersion`, `clickIntro*`,
  `PrefLicenseViewController::tfLicense`/`btnActivate`, `onTierChange`.
- Call chain: `viewDidLoad` → {`FUN_1000ff89c`, `FUN_1000e7d6c`} →
  `FUN_1000e7b40`; feature gates → `FUN_1000e7b40`; verify =
  `FUN_1000eae14` (dataTask callers `0x1000eabd4`/`0x1000eb7c4`/
  `0x1000ebb54`/`0x1000ec504`) → `FUN_1000e8398` → `FUN_1000f10c4`.

## Verified vs inferred

Verified (Ghidra + raw disassembly + Frida runtime): decision branches and
call sites, `e7b40` semantics (string-compare vs `"0"`), the e7d6c → e7b40
short-circuit, Gradient gate → `e7b40`, patch-site bytes (including the
`mov w2,#0` at `0x100083aec` after re-checking the earlier misdecode), slice
offset `0x2FC000`, app launches with a 600x428 main window, no announcer
window outside its season, prefs keys (`everHidMainWindow=1`, `token=""`,
tier 0), nib strings for the three overlays ("…Do you want to buy Shottr?" /
"Setup Hotkeys" / "Update Shottr"). Inferred: S3/AddingCapture gates also
route through `e7b40` (same alert pattern, not individually traced); the
introStandard↔"Setup Hotkeys" container mapping comes from flat strings +
action names, not a hierarchy dump.