# toolbox

Personal command-line tools and application configs that live on this machine.
This checkout is the source of truth: `install.sh` only creates symlinks into
`~/.local/bin`, `~/.config`, `~/.claude/skills` and `~/.gemini/config/plugins`,
so editing a file here changes the installed tool, config, skill or plugin
immediately — there is no build or copy step to remember.

**Each tool's own `--help` is its documentation.** Flags, keys, environment
variables and behavior belong there (or in the header comment for scripts
without a `--help`), so a user who has the tool installed never needs the repo.
`README.md` stays a one-line-per-tool index plus install instructions — when a
tool changes, update its `--help` first and only touch `README.md` if the
one-liner stopped being true.

## Layout

| Path | What goes there |
|------|-----------------|
| `bin/` | Everything that ends up on `PATH`. One self-contained script per tool, or a symlink into `lib/` for tools that span several files. |
| `lib/<tool>/` | Multi-file tools with their own dependencies (`package.json`, lockfile, config). |
| `config/<app>` | Application configs, one entry per `~/.config` name — a whole directory (`config/helix`) or a single file (`config/starship.toml`). |
| `skills/<name>/` | Claude skills, one directory per skill with a `SKILL.md`. Linked into `~/.claude/skills`, so they apply in every project, not just this one. |
| `plugins/<name>/` | Antigravity plugins, one directory per plugin with `plugin.json` (and optional `hooks.json`, `skills/`, `rules/`). Linked into `~/.gemini/config/plugins`. |
| `iso/<image>/` | Bootable images built from this checkout. Not linked anywhere by `install.sh`; each has its own build script and workflow. |
| `win/` | Windows-only utilities (e.g. `win/capslang`) with their own `install.ps1` and Mac cross-build/deploy helper `deploy.sh`. Not linked by `install.sh`. |
| `install.sh` | Links `bin/*` into `$PREFIX/bin` (default `~/.local`), `config/*` into `$XDG_CONFIG_HOME` (default `~/.config`), `skills/*` into `~/.claude/skills` and `plugins/*` into `~/.gemini/config/plugins`, installs `lib/` dependencies, reports missing external commands. |

Adding a tool: drop a single executable file in `bin/`, or put the package in
`lib/<name>/` and symlink `bin/<name> -> ../lib/<name>/<entrypoint>`. Then
re-run `./install.sh`, make sure the tool explains itself under `--help`, and add
a one-line row to the `README.md` table. Nothing else knows about the tool list —
the script globs `bin/`.

Adding a config: move the real thing out of `~/.config` and into `config/` under
the same name, then `./install.sh --force`. Directories are linked whole, so
whatever the application writes inside them lands in this checkout — which is the
point, and also why a directory that holds machine-local state does not belong
here.

## install.sh

`bin/`, `config/`, `skills/` and `plugins/` go through the same `link_tree`, so all four
behave the same way. `--force` is needed when something real (not a link) already sits on a
target name — it may be the user's own copy, so it is moved to `<name>.bak`
rather than deleted, and a `<name>.bak` already in the way stops the entry.
`--dry-run` prints the plan; `--no-config` skips `~/.config` entirely.

Removal works off the destination directories, not off `bin/` and `config/`:
`--uninstall` globs `$PREFIX/bin` and the config directory, keeps every link
whose target lies inside this checkout and drops those — so an entry deleted from
the checkout still gets cleaned up. A plain install does the same sweep for links
that no longer resolve, which is what removing an entry leaves behind.

## Working on the tools

`lib/glab-mrs` is a Bun package — typecheck it with `bunx tsc --noEmit` from
inside that directory. Its files split as: `main.ts` (app: modes, key handling,
rendering), `term.ts` (colors, width-aware string ops, key decoding,
alternate-screen surface), `markdown.ts` (markdown→ANSI), `images.ts` (fetch,
sizing, terminal graphics protocols), `glab.ts` (every subprocess — `glab`, the
browser, the clipboard, the CI endpoints). It is on `PATH` twice: `bin/glab-mrs`
and `bin/glmr` are two links to the same `main.ts`, so the name it is called by
is not something the tool can read — `--help` spells both out by hand.

`lib/raycast` is the Toolbox extension for Raycast: `GitLab: Show MRs`,
`GitLab: MR Name` and `Shell`. It is not on `PATH`: `bun run dev` inside it
registers it with Raycast (it stays after ⌃C), and `bunx ray build -e dist -o
~/.config/raycast/extensions/toolbox` puts the optimized build in place of the
development one. Logic lives in modules that do not import `@raycast/api`, so
`bun test` can load them — keep new logic there; `bunx tsc --noEmit` checks
`src/` (`-p test` checks the tests), and `bun test/smoke.ts <host>
<group/project>` runs every GraphQL query against a real host — keep work hosts
and project names out of the repository, it is public. `@raycast/api` is pinned
to 1.104 to match the installed Raycast (2.x targets the new desktop app).
Tokens come from glab's `config.yml`, because Raycast hands an extension none of
the shell's environment; hosts are never cached, since a `Host` carries its
token. Project avatars are fetched through `/api/v4/projects/:id/avatar` and
kept in the extension's support directory — the avatar url itself only answers
a browser session. `Shell` runs an interactive login zsh in its own process
group, because an interactive zsh ignores SIGTERM: stopping signals the group.

`adoc` is **not in this checkout at all** — it is [its own
tool](https://github.com/pashokitsme/adoc), and `install.sh` installs it with
`bun install -g github:pashokitsme/adoc`, plus its agent skill through `gh skill
install` — either failing is a warning, and `--no-adoc` skips both (the rescue
image does). Nothing here links to it, so changing that tool means working in its
own repository. Note that re-running `bun install -g` does not pick up a new
commit — it keeps the cached git ref even with `--force`; updating is
`bun remove -g adoc` followed by a fresh install.

Private external repos (`PRIVATE_REPOS` in `install.sh`, currently
[`pashokitsme/avito`](https://github.com/pashokitsme/avito)) also live in their
own repositories. `install.sh` reuses a sibling checkout (`../<name>`) if
present or clones into `$TOOLBOX_REPOS_DIR` (default
`~/.local/share/toolbox/repos`, overridable with `--repos-dir`) using strictly
non-interactive git (`GIT_TERMINAL_PROMPT=0`, `BatchMode=yes`, `</dev/null`),
then installs dependencies, builds an optional `native/Cargo.toml`, and links
binaries (`avito`, `adoc-avito`) and skills (`skills/avito`). When private
access is missing (401/403/404, unauthenticated machine), the repo is skipped
cleanly with a friendly notice and exit 0; `--no-private` skips all private
repos explicitly.

`bin/git-ai-commit` has a byte-identical twin in the `gramax-team` workspace as
`git-ai-commit.sh`, which predates this repo. Change it here.

`bin/tauri-win` and `bin/prl-win-run` only work together: the first cross-builds
and launches, the second is the cargo runner wired into `~/.cargo/config.toml`.
Touching one usually means checking the other.

`iso/rescue-usb` builds on SystemRescue instead of from scratch: `build.sh`
verifies the SystemRescue ISO against the committed signing key, unsquashes its
root, chroots in with `chroot.sh`, repacks the rootfs, and recompresses the XZ
tail of `sysresccd.img` with a standard 8 MiB LZMA2 dictionary (verified with
`busybox xzcat` — SystemRescue's 128 MiB dictionary makes older Ventoy's
busybox `xzcat` fail with `xzcat: corrupted data` / `INIT NOT FOUND`). Every
pacman package comes from SystemRescue's archive snapshot, never rolling Arch
(bun, Claude Code and `agy` come from their own releases). `chroot.sh` checks
each SystemRescue file before editing it, so a new release that moved something
stops the build — fix the check, don't loosen it. The image clones the toolbox
commit being built, so commit before `docker-build.sh`. The smoke check lives
in the image (`rootfs/usr/local/lib/rescue-usb/smoke`) and runs on
`rescue_usb_smoke=1`; `qemu.sh --smoke` is how both the Mac and CI run it.
Under Rosetta pacman runs with `--disable-sandbox` (no seccomp there), and
anything handed into the chroot goes through `/var/tmp`, since `arch-chroot`
mounts its own `/tmp`. SystemRescue's quirks the image works around: its
`mesa-minimal` has no OpenGL drivers (ghostty needs the real `mesa`, and Zed
needs Vulkan drivers + `vulkan-swrast` fallback), its global
zshrc is grml's, whose prompt `config/zsh/zshrc` switches off for starship, Arch
names helix `helix` and Zed `zeditor` (the image links `hx` and `zed`, and sets
Zed as default handler in `/root/.config/mimeapps.list` for text/source MIME
types), and Arch's bun needs AVX2 (the image takes bun's baseline build). `install.sh` skips `lib/raycast` off macOS.
`sshd` (key-only via `rootfs/root/.ssh/authorized_keys`, public key only) and
`avahi-daemon` (`rescue-usb.local`) are enabled with TCP/22 and UDP/5353 open
in iptables alongside `tailscale0`, so an agent on another machine can `ssh
rescue-usb` straight in (`rescue-ssh` prints IPs and status).
`rootfs/root/Desktop/guide.md` is the situation-by-situation guide to the
image's tools (Russian); `rootfs/root/AGENTS.md` (symlinked from
`~/.claude/CLAUDE.md` and `~/.gemini/GEMINI.md`) imports it for `agy`, Claude
Code, and remote agents. Check a command against the built image before putting
it there.
