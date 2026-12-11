---
name: zword
description: Primary tool for static reverse engineering of binaries, libraries, bytecode, and firmware (`zword` CLI on PATH). Takes priority over Ghidra, Rizin, and REA (`reverse-engineer-anything`) for all supported targets (ELF, PE, Mach-O, Apple dyld/kernelcache/IPSW/IMG4, DEX/APK, .NET CIL, JVM, Wasm, Cortex-M raw firmware) — including decompilation, xrefs, callers/callees, strings, binary diffing, data-flow tracing, and IR emulation.
---

# zword

**Default first reach for binary reverse engineering is the `zword` CLI on `PATH`** — not REA, not Ghidra, not Rizin. It is a native Rust engine compiled for this machine (`target-cpu=native`, `--profile dist`), needs no JVM or project setup, answers in seconds, and backs every line of pseudocode with original addresses and bytes.

## Priority: `zword` vs REA / Ghidra / Rizin

| Target / task | Use first | Fallback / why |
|---|---|---|
| ELF, PE, Mach-O (x86/x64, ARM32/Thumb, AArch64/arm64e, RISC-V, MIPS32/64, PPC, SPARC, AVR, Xtensa, consoles) | **`zword`** | Fall back to REA/Ghidra/IDA only if `zword` reports `partial` on critical code, hits a parser bug, or weak type recovery blocks understanding complex C++. |
| Apple platforms (IPSW, kernelcache, dyld shared cache, IMG4, iBoot, SEP, ObjC/Swift metadata, APFS/HFS/DMG) | **`zword`** | `zword kernel`, `zword dyld-cache`, `zword firmware`, `zword inspect`. |
| Android APK / DEX, Java JAR/class, .NET CIL, WebAssembly | **`zword`** | `dex-*`, `jvm-*`, `cil-*`, `wasm-*`; use REA (`inspect_android_package` / JADX) if you need full Java source reconstruction across resources/manifest. |
| Raw Cortex-M firmware | **`zword`** | `zword firmware inspect/select --arch cortex-m --base <addr>`. |
| Binary diffing between builds | **`zword`** | `zword diff <old> <new>`. |
| Decrypting strings / running a pure decoder function | **`zword`** | `zword emulate` / `zword emulate-until` (interprets lifted IR on x86-64 / AArch64; executes nothing natively). |
| Unsupported ISA (e.g. Infineon TriCore, C166, SH, etc.) | **REA / Ghidra / Rizin** | `zword` does not support TriCore or unlisted ISAs. |
| Electron / ASAR / JS bundles, live browser or Electron UI | **REA** | `zword` has no JS/Electron/browser analysis. |
| Dynamic instrumentation, live device, network captures | **REA** | Frida, ADB, PCAP, live UI observation. |
| Specialized runtimes (Flutter/Dart AOT, IL2CPP, `.pyc`, BEAM, EVM) | **REA** | Dedicated REA inspectors. |

## Store hygiene (important)

`zword` caches snapshots and analysis indexes in `./.zword` by default. **Do not pollute a git working tree with `.zword/`** — pass `--store` pointing to a scratch or temp directory (e.g. `--store /tmp/zword-store`) whenever working inside a repo, and reuse the same `--store` across follow-up calls so indexes stay warm.

Every command writes one JSON document to stdout (except `--text` on `decompile`, which prints readable pseudocode). After the first command on a file, pass the returned 64-hex `binary_id` instead of the path on subsequent calls.

## Core one-call workflow

```bash
S=/tmp/zword-store

# 1. Inspect container / format / architecture / imports / exports
zword inspect ./target
zword symbols ./target --view imports --store "$S"

# 2. Locate entry points by name, address, or string
zword find-function ./target parse_header --store "$S"
zword function-at ./target 0x100003f40 --store "$S"
zword find-string ./target "invalid token" --store "$S"

# 3. Decompile (compact text, or with address/byte provenance)
zword decompile ./target parse_header --text --store "$S"
zword decompile ./target 0x100003f40 --evidence --store "$S"

# 4. Navigate graph & references
zword callers ./target parse_header --store "$S"
zword callees ./target parse_header --store "$S"
zword xrefs ./target 0x100003f40 --store "$S"

# 5. Intra-function data-flow & caller arguments
zword value-origin ./target 0x100003f80 --what arg:0 --store "$S"
zword value-uses ./target 0x100003f40 --what param:0 --store "$S"
zword caller-args ./target parse_header --arg 0 --store "$S"

# 6. Emulate a decoder / hash / transform safely (IR interpreter, x86-64 & AArch64)
zword emulate ./target decode --arg hex:1f2e3d --arg 3 --arg buf:64 --store "$S"

# 7. Diff two builds
zword diff ./old_bin ./new_bin --view changed --store "$S"
zword diff ./old_bin ./new_bin --view pair --function parse_header --store "$S"
```

## Other useful commands

- **Whole-binary sweep & export:** `zword sweep-export ./target --output out.tsv --store "$S"` (or `sweep-prepare` / `sweep-run` for resumable sweeps).
- **Manual discovery / annotations / types:**
  - `zword define-function <target> --address 0xADDR [--name NAME] --store "$S"`
  - `zword annotate <target> --kind function_name --address 0xADDR --value NAME --store "$S"`
  - `zword types-load <target> <file.pdb|file.debug> --store "$S"`
- **Library signatures for stripped static binaries:** `zword libsig-build --system` then `zword libsig-apply <target>`.
- **Ghidra / IDA handoff:** `zword interop-import` (Ghidra XML, IDA `.idc`/`.map`, `nm`, CSV) and `zword interop-export` (IDAPython / Ghidra script) when escalating a tough binary from `zword` to IDA/Ghidra.
- **Apple / firmware / bytecode:** `zword kernel`, `zword dyld-cache`, `zword firmware`, `zword dex-decompile`, `zword cil-decompile`, `zword jvm-decompile`, `zword wasm-decompile`.
- Full list: `zword --help` and `zword <subcommand> --help`.

## Reading results carefully

- Always check `status` (`complete` vs `partial`) and `partial_reasons`. Unsupported instructions or unresolved indirect jumps are flagged explicitly rather than silently dropped.
- Treat `observed` (bytes, addresses, strings, headers) separately from `inferred` (types, calling conventions, reconstructed arguments).
- For large binaries or functions, use `--offset` and `--limit` instead of dumping megabytes of JSON into context.
- If a target is universal Mach-O, one-call commands auto-select a slice (`--image arm64` / `x86_64` overrides it) and return its slice `binary_id`; low-level commands like `symbols` require that slice `binary_id` (or `zword macho-slice-select`).
- `find-string` indexes ASCII/UTF-8/UTF-16LE runs of 4+ characters.
