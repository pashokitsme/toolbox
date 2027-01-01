# toolbox

Personal command-line tools and application configs. `install.sh` links `bin/*`
into `~/.local/bin`, `config/*` into `~/.config`, `skills/*` into
`~/.claude/skills` and `plugins/*` into `~/.gemini/config/plugins`, so this
checkout is the live copy — edit a file here and the installed tool, config,
skill or plugin changes with it.

```sh
./install.sh                    # link everything, install lib/ dependencies and adoc
./install.sh --only claude-guard # install only one tool (and its alias + lib/ deps), skip configs & skills
./install.sh --dry-run          # print the plan, change nothing
./install.sh --force            # move whatever sits on a target name to <name>.bak
./install.sh --uninstall        # remove every link that points into this checkout
./install.sh --prefix /opt      # install tools under /opt/bin instead of ~/.local/bin
./install.sh --config-dir DIR   # link configs into DIR instead of ~/.config
./install.sh --no-config        # tools only, leave ~/.config alone
./install.sh --no-skills        # leave ~/.claude/skills alone
./install.sh --no-plugins       # leave ~/.gemini/config/plugins alone
./install.sh --no-adoc          # skip adoc and its agent skill
./install.sh --no-private       # skip private external repos (e.g. avito)
./install.sh --repos-dir DIR    # clone private repos under DIR (default ~/.local/share/toolbox/repos)
```

## Tools

- **`glab-mrs`** — Full-screen browser for GitLab merge requests and their pipelines: filter and read merge requests, watch job statuses, tail job logs, retry or cancel jobs and pipelines. Give it a link or a number to open that one merge request, `-y` to copy its link and be done.
- **`glmr`** — `glab-mrs` under a shorter name — the same tool, for `glmr 3614`.
- **`adoc`** — Car parts off autodoc.ru without a browser: search by part number or name, product card with rating and reviews, seller prices and delivery times, and your own basket, favorites and orders. Not linked from here — [its own tool](https://github.com/pashokitsme/adoc), which `install.sh` installs with `bun install -g`.
- **`avito`** (and **`adoc-avito`**) — Standalone CLI for searching Avito (cars, rentals, auto parts across Russia, goods, detail cards & photos, saved filters) plus a Contract v1 provider (`adoc-avito`) discovered automatically by `adoc`. Lives in its own private repo ([`pashokitsme/avito`](https://github.com/pashokitsme/avito)): `install.sh` clones/updates it non-interactively and links `avito`, `adoc-avito` and `skills/avito` when you have access, and skips it cleanly with exit 0 when private access is absent.
- **`drive2`** — Zero-login CLI for DRIVE2 (`drive2.ru`) powered by `obscura --stealth`: browse the `/cars/` catalog (brands, models, generations, cars), filter `/experience/` logbooks by topic (107 offline rubrics), engine, transmission, drive, sort order and client-side `--grep`, read full posts (`/l/`, `/b/`, `/c/`) with comments and optional photo downloads, and inspect car profiles (`/r/...`) with their logbooks.
- **`ccp`** — Claude Code account profiles: several logins on this machine that share everything else — sessions, settings, skills, plugins — so moving between accounts is `ccp use <name>` instead of logging out and back in. Switches the command line and the Claude Desktop app together (the app restarts). Needs `eval "$(ccp --shell-init)"` in `~/.zshrc`, a one-time `ccp migrate <name>` with Claude quit, and one login per profile in each.
- **`claude-guard`** — Privacy and telemetry firewall for Claude Desktop and Claude Code CLI: routes both through a local filter proxy (`127.0.0.1:8899`, managed as a `launchd` agent, plus `eval "$(cguard --shell-init)"` in `~/.zshrc` for terminal `claude`) that drops Datadog logs/RUM, `event_logging/v2/batch` (`tengu_*`), Sentry, Intercom, Segment and Stripe fingerprinting while letting chat, auth, auto-updates and Remote Control through. Shows live blocked/allowed counters (`status`), top blocked event names (`events`), and request logs (`log`), and turns the proxy on or off (`on` / `off`).
- **`cguard`** — `claude-guard` under a shorter name — the same tool, for `cguard status` or `cguard off`.
- **`gh-notif-prune`** — Marks GitHub notifications about closed issues and pull requests as done, so they leave the inbox; `--dry-run` lists them first, `--repo` and `--reason` narrow it down.
- **`git-ai-commit`** — Stages everything, writes the commit message with Claude from the staged diff, commits and pushes.
- **`gxurl`** — A Gramax link in, the same page in the enterprise app (`-e`) or back in the regular one (`-r`), or the article's path inside the catalog (`-p`) out; addresses and the storage come from `GXURL_*` variables; a small picker asks which when none is given. Takes the link as an argument, from stdin or from the clipboard, and puts the result on the clipboard.
- **`mcz`** — Shrinks photos and videos with ImageMagick and ffmpeg: pick them in a full-screen list or the macOS file dialog, or name them on the command line, and get `name.compressed.ext` beside each — EXIF dropped, color profile kept, and only when it came out smaller. Profiles `fast` and `small`, tuned in `mcz.toml`.
- **`ofetch`** — Renders a page in the obscura headless browser and saves it as markdown (or text, html, links, assets), printing the file path and a preview rather than the whole document — so an agent can grep out the part it needs.
- **`session-namer`** — Antigravity plugin + CLI that automatically names sessions as `<Glyph> <Project>: <Summary>` (Nerd Font v3 glyphs for `Running`, `Ask`, `Review`, `Done`, customizable in `config.json`) via `PreInvocation`/`Stop` hooks and Gemini Helium, with two-tier manual-rename protection, `--reformat`, `--batch-rename`, `--unlock` and `--rollback`.
- **`cmdtab-reopen`** — macOS: ⌘Tab to an app with no open windows opens one, the way a click on its Dock icon does, instead of showing the bare desktop. A launchd agent; `cmdtab-reopen install` once.
- **`cargo-prune`** — macOS/Linux: prunes stale duplicate Cargo build hashes (Cargo 1.100+ `build/<crate>/<hash>` layout) and old incremental compilation sessions while keeping the newest hash per `(crate, target, features, profile, rustflags)` warm; supports `--only-triple`, `--root`, `--keep`, `--dry-run`, plus `cargo-prune wrap -- <args...>` (aliased to `cargo` in `config/zsh/zshrc`) to prune the compiled target triple in the background after build/test/check commands without shadowing `cargo` on `PATH`. Skipped on Windows.
- **`tauri-win`** — Runs `tauri dev` for the Gramax desktop app cross-compiled to Windows, with the app itself running in a Parallels VM.
- **`prl-win-run`** — The cargo runner behind `tauri-win`: executes a Windows binary inside the Parallels VM. Not called by hand.

## Configs

Every entry of `config/` is linked into `~/.config` under the same name —
`ghostty`, `helix`, `zellij` and `zsh` as whole directories (so files an
application writes into its own directory land in this checkout),
`starship.toml` and `mcz.toml` as single files.

`config/zsh/zshrc` is the half of the shell setup every machine shares — the
Mac's own `~/.zshrc` (tokens, Homebrew, work variables) sources it, and so does
the rescue image.

## Skills

Every entry of `skills/` is linked into `~/.claude/skills` under the same name,
so Claude picks it up in every project.

- **`drive2`** — How to browse DRIVE2 car catalogs, filter `/experience/` logbooks by model/generation/topic/grep, read posts with comments and photos, and inspect car profiles via the local `drive2` CLI without logging in.
- **`obscura`** — When to use the obscura headless browser and `ofetch` over `WebFetch`, `WebSearch` or Playwright, which of the 37 `browser_*` MCP tools to reach for and which of them are quietly broken, and the places obscura's own docs disagree with the shipped binary.
- **`zword`** — Primary static reverse engineering workflow using the `zword` CLI ahead of Ghidra, Rizin, and REA for supported binaries, bytecode, Apple platforms, and Cortex-M firmware, with fallback boundaries and `--store` hygiene.

## Plugins

Every entry of `plugins/` is linked into `~/.gemini/config/plugins` under the
same name, so Antigravity discovers it globally.

- **`session-namer`** — Live status emoji + Russian summary auto-naming hooks (`PreInvocation` / `Stop`) backed by `agy -p --model gemini-helium-low`; reads optional project shorthand hints from `~/.gemini/project-shorthands.json` and stores runtime state in `~/.gemini/session-namer/`.

## Images

- **`iso/rescue-usb`** — SystemRescue for the Ventoy stick with my packages, this toolbox, tailscale, key-only SSH + mDNS (`rescue-usb.local`), `agy` and Claude Code baked in. A guide to its tools by situation sits on its desktop (`guide` in a terminal), and `/root/AGENTS.md` pulls it in for local and remote agents. `docker-build.sh` builds it on the Mac, `qemu.sh` boots it; the `rescue-usb` workflow (run by hand) builds and smoke-tests it and leaves the ISO as an artifact.

## Windows

- **`win/capslang`** — Minimal Rust CapsLock keyboard layout switcher for Windows (`CapsLock` switches layout silently without the Win11 HUD, `Shift+CapsLock` toggles real CapsLock, runs elevated via logon Scheduled Task so it also works in Administrator windows). `win/install.ps1` installs/uninstalls on Windows; `win/deploy.sh <host>` cross-compiles on macOS and deploys over SSH.

## Patches

- **`patches/parallels`** — `patch.sh` kills the "Parallels Desktop Update" prompt window by patching two functions in `libPrlGui.3.dylib` (arm64 slice) to `mov w0,#0; ret`; `--check` reports state, `--restore` puts the original back. `report.md` carries the full RE analysis, so a future Parallels update can be re-patched without redoing the research.
- **`patches/shottr`** — `patch.sh` cracks Shottr: the license predicate returns true (all "after license activation" features unlocked) and the startup intro overlays are suppressed. `report.md` carries the RE analysis for re-patching after updates.

## Raycast

`lib/raycast` is the Toolbox extension for Raycast; `install.sh` leaves Raycast
alone. A command that takes an argument can also be a fallback command (run
Manage Fallback Commands in Raycast), which hands it whatever is typed in the
root search:

- **`GitLab: Show MRs`** — Merge requests of a project: projects in the order you last opened them, filters by people, state, draft and pipeline, details in a side panel, ⌘C for a titled link. A merge request link pasted into its search turns into that merge request.
- **`GitLab: MR Name`** — A merge request link in, the same link titled with the merge request's name out, on the clipboard. Takes the link as its argument or, once it is a fallback command, straight from the root search; without one it opens a prompt filled in from the clipboard.
- **`Shell`** — A zsh command line: runs a command from `~` with your `~/.zshrc` and shows what it prints. Without a command it opens a prompt as wide as the search bar, over the commands run before. Give it the alias `!` in Raycast's settings.

GitLab hosts and tokens come from glab's own config, so a host shows up once
`glab auth login --hostname <host>` has saved a token for it (a token kept in
the keychain is not seen). To put the extension into Raycast:

```sh
cd lib/raycast
bun install                    # ./install.sh does this too
bun run dev                    # registers it with Raycast; stop it with ⌃C
bunx ray build -e dist -o ~/.config/raycast/extensions/toolbox   # the optimized build in its place
```

| Keys in Show MRs | |
|---|---|
| ↵ | details of the merge request in a side panel |
| ⌘C / ⌘⇧C | copy a link titled with the merge request's name / the same as markdown |
| ⇧↵ | open in the browser |
| ⌘1 / ⌘2 | only merge requests by me / by Claude — again to clear |
| ⌘F | state, draft, pipeline, reviewer, assignee, or any author |
| ⌘R | refresh |

| Keys in Shell | |
|---|---|
| ↵ | run what is typed, or the command from history |
| ⌘E / ⌘⌫ | put a command from history into the prompt / forget it |
| ⌘. | stop the running command (closing the view stops it too) |
| ⌘C / ⌘⇧C | copy the output / the command |
| ⌘R | run it again |

Claude's GitLab username (`claude` unless set) is in the extension's
preferences in Raycast.

Each tool documents its own flags, keys and environment variables: run it with
`--help` (`glab-mrs --help`, `git-ai-commit --help`), or read the comment block
at the top of the file for the two Parallels scripts.
