#!/usr/bin/env bash
# Links every tool in bin/ into $PREFIX/bin (default ~/.local/bin), every
# directory in config/ into $XDG_CONFIG_HOME (default ~/.config), every skill in
# skills/ into ~/.claude/skills, every plugin in plugins/ into
# ~/.gemini/config/plugins, and prepares whatever the multi-file tools in lib/
# need.
#
# Usage:
#   ./install.sh [options] [tool...]
#
# Options:
#   -n, --dry-run        Print what would happen, change nothing
#   -f, --force          Move aside whatever sits on a target name, as <name>.bak
#       --uninstall      Remove the links this script created
#       --only TOOL      Install only TOOL (and its alias/lib); repeatable, or pass TOOL as positional args
#       --prefix DIR     Install tools under DIR instead of ~/.local
#       --config-dir DIR Link configs into DIR instead of ~/.config
#       --no-config      Leave the config directory alone
#       --skills-dir DIR Link skills into DIR instead of ~/.claude/skills
#       --no-skills      Leave the skills directory alone
#       --plugins-dir DIR Link Antigravity plugins into DIR instead of ~/.gemini/config/plugins
#       --no-plugins     Leave the plugins directory alone
#       --no-adoc        Skip installing adoc and its agent skill
#       --no-private     Skip private external repos (e.g. avito)
#       --repos-dir DIR  Clone private repos under DIR (default ~/.local/share/toolbox/repos)
#   -h, --help           Show this help and exit
#
# Links are relative to nothing — they point at this checkout, so editing a
# tool or a config here takes effect immediately, and moving the checkout
# breaks them (re-run the script after a move).

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${PREFIX:-$HOME/.local}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
SKILLS_DIR="$HOME/.claude/skills"
PLUGINS_DIR="$HOME/.gemini/config/plugins"
PRIVATE_REPOS_DIR="${TOOLBOX_REPOS_DIR:-$HOME/.local/share/toolbox/repos}"
PRIVATE_REPOS_DIR_EXPLICIT="${TOOLBOX_REPOS_DIR:+1}"
DRY_RUN=0
FORCE=0
UNINSTALL=0
WITH_CONFIG=1
WITH_SKILLS=1
WITH_PLUGINS=1
NO_PLUGINS=0
WITH_ADOC=1
WITH_PRIVATE=1
ONLY_TOOLS=()

# Private external repositories (not part of this checkout).
# Format: "<name>|<git_url>|<bin:relpath,...>|<skill:relpath,...>"
# Each repo is fetched/cloned non-interactively; if access is denied or missing,
# it is skipped cleanly so install.sh still finishes with exit 0.
PRIVATE_REPOS=(
	"avito|https://github.com/pashokitsme/avito.git|avito:bin/avito.ts,adoc-avito:src/adoc-provider/main.ts|avito:skills/avito"
)
if [ -n "${TOOLBOX_PRIVATE_REPOS:-}" ]; then
	PRIVATE_REPOS=()
	while IFS= read -r __entry; do
		[ -n "$__entry" ] && PRIVATE_REPOS+=("$__entry")
	done <<<"$TOOLBOX_PRIVATE_REPOS"
	unset __entry
fi

usage() {
	sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
	case "$1" in
	-n | --dry-run) DRY_RUN=1 ;;
	-f | --force) FORCE=1 ;;
	--uninstall) UNINSTALL=1 ;;
	--no-config) WITH_CONFIG=0 ;;
	--no-skills) WITH_SKILLS=0 ;;
	--no-plugins)
		WITH_PLUGINS=0
		NO_PLUGINS=1
		;;
	--no-adoc) WITH_ADOC=0 ;;
	--no-private) WITH_PRIVATE=0 ;;
	--repos-dir)
		PRIVATE_REPOS_DIR="${2:?--repos-dir needs a directory}"
		PRIVATE_REPOS_DIR_EXPLICIT=1
		shift
		;;
	--only)
		IFS=',' read -r -a __only_parts <<<"${2:?--only needs a tool name}"
		ONLY_TOOLS+=("${__only_parts[@]}")
		unset __only_parts
		shift
		;;
	--only=*)
		IFS=',' read -r -a __only_parts <<<"${1#--only=}"
		ONLY_TOOLS+=("${__only_parts[@]}")
		unset __only_parts
		;;
	--prefix)
		PREFIX="${2:?--prefix needs a directory}"
		shift
		;;
	--config-dir)
		CONFIG_DIR="${2:?--config-dir needs a directory}"
		shift
		;;
	--skills-dir)
		SKILLS_DIR="${2:?--skills-dir needs a directory}"
		shift
		;;
	--plugins-dir)
		PLUGINS_DIR="${2:?--plugins-dir needs a directory}"
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	-*)
		echo "install: unknown option $1" >&2
		usage >&2
		exit 2
		;;
	*)
		ONLY_TOOLS+=("$1")
		;;
	esac
	shift
done

is_private_tool() { # is_private_tool <name>
	[ "${#PRIVATE_REPOS[@]}" -gt 0 ] || return 1
	local needle="$1" entry rname _url bins _skills pair bname
	for entry in "${PRIVATE_REPOS[@]}"; do
		IFS='|' read -r rname _url bins _skills <<<"$entry"
		[ "$needle" = "$rname" ] && return 0
		if [ -n "$bins" ]; then
			IFS=',' read -r -a __bin_pairs <<<"$bins" || true
			for pair in "${__bin_pairs[@]}"; do
				bname="${pair%%:*}"
				[ "$needle" = "$bname" ] && return 0
			done
		fi
	done
	return 1
}

if [ "${#ONLY_TOOLS[@]}" -gt 0 ]; then
	WITH_CONFIG=0
	WITH_SKILLS=0
	WITH_PLUGINS=0
	WITH_ADOC=0
	WITH_PRIVATE=0
	for __t in "${ONLY_TOOLS[@]}"; do
		if [ "$__t" = adoc ]; then
			WITH_ADOC=1
		elif is_private_tool "$__t"; then
			WITH_PRIVATE=1
		elif [ -d "$REPO/plugins/$__t" ]; then
			[ "$NO_PLUGINS" = 1 ] || WITH_PLUGINS=1
		elif [ ! -e "$REPO/bin/$__t" ]; then
			echo "install: unknown tool '$__t' (not in bin/ or plugins/)" >&2
			exit 2
		fi
	done
	unset __t
fi

BIN="$PREFIX/bin"

say() { printf '%s\n' "$*"; }
# result lines are noise in a dry run — `run` already printed the command
note() { [ "$DRY_RUN" = 1 ] || say "$*"; }
run() {
	if [ "$DRY_RUN" = 1 ]; then
		say "  would: $*"
	else
		"$@"
	fi
}

# Every link this script ever made points into $REPO, so the destination
# directory itself is the list — no need to consult bin/ or config/, which may
# no longer hold the entry a stale link was made for.
ours() { # ours <directory>
	local dir="$1" link
	[ -d "$dir" ] || return 0
	for link in "$dir"/*; do
		[ -L "$link" ] || continue
		case "$(readlink "$link")" in
		"$REPO"/*) printf '%s\n' "$link" ;;
		esac
	done
}

linked=0
skipped=0
pruned=0

# True when no tool filter is active, or when <name> in bin/ was requested (or
# shares its target with a requested bin/ entry, e.g. cguard <-> claude-guard).
want_bin() { # want_bin <name>
	[ "${#ONLY_TOOLS[@]}" -eq 0 ] && return 0
	local candidate="$1" want target_c target_w
	target_c="$(readlink "$REPO/bin/$candidate" 2>/dev/null || printf '%s' "$candidate")"
	for want in "${ONLY_TOOLS[@]}"; do
		[ "$candidate" = "$want" ] && return 0
		target_w="$(readlink "$REPO/bin/$want" 2>/dev/null || printf '%s' "$want")"
		[ "$target_c" = "$target_w" ] && return 0
	done
	return 1
}

want_lib() { # want_lib <lib dir name>
	[ "${#ONLY_TOOLS[@]}" -eq 0 ] && return 0
	local lib="$1" want target
	for want in "${ONLY_TOOLS[@]}"; do
		[ "$lib" = "$want" ] && return 0
		target="$(readlink "$REPO/bin/$want" 2>/dev/null || true)"
		case "$target" in
		"../lib/$lib/"*) return 0 ;;
		esac
	done
	return 1
}

want_plugin() { # want_plugin <plugin dir name>
	[ "${#ONLY_TOOLS[@]}" -eq 0 ] && return 0
	local plugin="$1" want
	for want in "${ONLY_TOOLS[@]}"; do
		[ "$plugin" = "$want" ] && return 0
	done
	return 1
}

want_private_repo() { # want_private_repo <repo name> <bins csv>
	[ "${#ONLY_TOOLS[@]}" -eq 0 ] && return 0
	local rname="$1" bins="$2" want pair bname
	for want in "${ONLY_TOOLS[@]}"; do
		[ "$want" = "$rname" ] && return 0
		if [ -n "$bins" ]; then
			IFS=',' read -r -a __bin_pairs <<<"$bins" || true
			for pair in "${__bin_pairs[@]}"; do
				bname="${pair%%:*}"
				[ "$want" = "$bname" ] && return 0
			done
		fi
	done
	return 1
}

# Link a single <target> into <dst_dir>/<name>, respecting --force and --dry-run.
link_one() { # link_one <target> <destination dir> <name>
	local target="$1" dst="$2" name="$3"
	local link="$dst/$name"
	[ -d "$dst" ] || run mkdir -p "$dst"

	if [ -L "$link" ] && [ "$(readlink "$link")" = "$target" ]; then
		say "  ok       $name (already linked)"
		linked=$((linked + 1))
		return 0
	fi

	# anything real on the target name is the user's own copy — do not eat it
	if [ -e "$link" ] && [ ! -L "$link" ]; then
		if [ "$FORCE" != 1 ]; then
			say "  skip     $name — $link exists and is not a link; re-run with --force"
			skipped=$((skipped + 1))
			return 0
		fi
		if [ -e "$link.bak" ]; then
			say "  skip     $name — $link.bak is in the way; move it away first"
			skipped=$((skipped + 1))
			return 0
		fi
		run mv "$link" "$link.bak"
		note "  saved    $name (kept the old one as $link.bak)"
	fi

	run ln -sfn "$target" "$link"
	note "  linked   $name"
	linked=$((linked + 1))
}

# One link per entry of <source>, named after it. Directories are linked whole:
# ~/.config/helix becomes a link to config/helix, so new files inside it land in
# this checkout rather than beside it.
link_tree() { # link_tree <source dir> <destination dir> <what left behind means>
	local src="$1" dst="$2" gone="$3" target name link
	[ -d "$dst" ] || run mkdir -p "$dst"

	for target in "$src"/*; do
		[ -e "$target" ] || continue
		name="$(basename "$target")"
		if [ "$src" = "$REPO/bin" ] && ! want_bin "$name"; then
			continue
		fi
		if [ "$src" = "$REPO/plugins" ] && ! want_plugin "$name"; then
			continue
		fi
		if [ "$src" = "$REPO/bin" ] && [ "$name" = cargo-prune ]; then
			case "$(uname -s)" in
			MINGW*|MSYS*|CYGWIN*)
				say "  skip     cargo-prune (macOS/Linux only)"
				continue
				;;
			esac
		fi
		link_one "$target" "$dst" "$name"
	done

	# an entry that left the checkout leaves a dangling link behind — sweep those
	while IFS= read -r link; do
		[ -n "$link" ] || continue
		[ -e "$link" ] && continue
		run rm "$link"
		note "  pruned   $(basename "$link") ($gone)"
		pruned=$((pruned + 1))
	done <<<"$(ours "$dst")"
}

# Non-interactive git wrapper: never hangs on username/password/passphrase prompts.
git_ni() {
	GIT_TERMINAL_PROMPT=0 \
		GCM_INTERACTIVE=never \
		GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=10}" \
		git -c credential.interactive=never "$@" </dev/null
}

# Locate an existing sibling checkout (e.g. ~/Source/repos/avito next to toolbox)
# unless --repos-dir / TOOLBOX_REPOS_DIR was set explicitly; otherwise use PRIVATE_REPOS_DIR.
private_repo_dir() { # private_repo_dir <name>
	local name="$1" sibling
	sibling="$(dirname "$REPO")/$name"
	if [ -z "$PRIVATE_REPOS_DIR_EXPLICIT" ] && [ -d "$sibling/.git" ]; then
		printf '%s\n' "$sibling"
	else
		printf '%s\n' "$PRIVATE_REPOS_DIR/$name"
	fi
}

# Clone a private GitHub repo non-interactively via git, falling back to gh CLI
# when gh is authenticated. Returns non-zero cleanly on auth/404/network failure.
clone_private_repo() { # clone_private_repo <url> <dest>
	local url="$1" dest="$2" slug=""
	if git_ni clone --quiet "$url" "$dest" >/dev/null 2>&1; then
		return 0
	fi
	rm -rf "$dest"
	case "$url" in
	https://github.com/*/*)
		slug="${url#https://github.com/}"
		slug="${slug%.git}"
		;;
	git@github.com:*/*)
		slug="${url#git@github.com:}"
		slug="${slug%.git}"
		;;
	esac
	if [ -n "$slug" ] && command -v gh >/dev/null 2>&1 && gh auth status </dev/null >/dev/null 2>&1; then
		if GIT_TERMINAL_PROMPT=0 gh repo clone "$slug" "$dest" -- --quiet </dev/null >/dev/null 2>&1; then
			return 0
		fi
		rm -rf "$dest"
	fi
	return 1
}

install_private_repo() { # install_private_repo <name> <url> <bins csv> <skills csv>
	local name="$1" url="$2" bins="$3" skills="$4" dir pair bname relpath sname
	want_private_repo "$name" "$bins" || return 0
	dir="$(private_repo_dir "$name")"

	if [ -d "$dir/.git" ]; then
		say "private repo $name ($dir)"
		if [ "$DRY_RUN" = 1 ]; then
			say "  would: sync $dir (git pull --ff-only)"
		elif command -v git >/dev/null 2>&1 && git -C "$dir" remote get-url origin >/dev/null 2>&1; then
			if [ -z "$(git -C "$dir" status --porcelain 2>/dev/null || true)" ]; then
				git_ni -C "$dir" pull --ff-only --quiet >/dev/null 2>&1 ||
					say "  note     $name — не удалось обновить, использую локальную копию"
			else
				say "  ok       $name (local checkout has uncommitted changes, skipping pull)"
			fi
		fi
	else
		if [ "$DRY_RUN" = 1 ]; then
			say "private repo $name ($url)"
			say "  would: clone $url into $dir (non-interactive; skip if no access)"
			return 0
		fi
		if ! command -v git >/dev/null 2>&1; then
			say "  skip     $name — пропущен приватный репо $name (git не установлен)"
			skipped=$((skipped + 1))
			return 0
		fi
		mkdir -p "$(dirname "$dir")"
		if ! clone_private_repo "$url" "$dir"; then
			rm -rf "$dir"
			say "  skip     $name — пропущен приватный репо $name (нет доступа)"
			skipped=$((skipped + 1))
			return 0
		fi
		say "cloned private repo $name into $dir"
	fi

	# Dependencies (Bun)
	if [ -f "$dir/package.json" ]; then
		if command -v bun >/dev/null 2>&1; then
			if [ "$DRY_RUN" = 1 ]; then
				say "  would: bun install --cwd $dir"
			else
				(cd "$dir" && bun install --silent) ||
					say "  warn     bun install failed for $name"
			fi
		else
			say "  warn     bun is missing — $name will not run"
		fi
	fi

	# Optional native Rust bridge (e.g. avito/native/Cargo.toml)
	if [ -f "$dir/native/Cargo.toml" ] &&
		[ ! -e "$dir/native/target/release/libwreq_bridge.dylib" ] &&
		[ ! -e "$dir/native/target/release/libwreq_bridge.so" ]; then
		if command -v cargo >/dev/null 2>&1; then
			if [ "$DRY_RUN" = 1 ]; then
				say "  would: cargo build --release --manifest-path $dir/native/Cargo.toml"
			else
				say "building $name native bridge with cargo"
				(cd "$dir/native" && cargo build --release --quiet) ||
					say "  warn     native build failed for $name — run cargo build --release in $dir/native"
			fi
		else
			say "  warn     cargo is missing — $name native bridge not built"
		fi
	fi

	# Binaries
	if [ -n "$bins" ]; then
		IFS=',' read -r -a __bin_pairs <<<"$bins"
		for pair in "${__bin_pairs[@]}"; do
			[ -n "$pair" ] || continue
			bname="${pair%%:*}"
			relpath="${pair#*:}"
			if [ ! -e "$dir/$relpath" ]; then
				say "  warn     $name: missing binary target $relpath"
				continue
			fi
			[ -x "$dir/$relpath" ] || run chmod +x "$dir/$relpath"
			link_one "$dir/$relpath" "$BIN" "$bname"
		done
		unset __bin_pairs
	fi

	# Skills
	if [ "$WITH_SKILLS" = 1 ] && [ -n "$skills" ]; then
		IFS=',' read -r -a __skill_pairs <<<"$skills"
		for pair in "${__skill_pairs[@]}"; do
			[ -n "$pair" ] || continue
			sname="${pair%%:*}"
			relpath="${pair#*:}"
			if [ ! -d "$dir/$relpath" ]; then
				say "  warn     $name: missing skill dir $relpath"
				continue
			fi
			link_one "$dir/$relpath" "$SKILLS_DIR" "$sname"
		done
		unset __skill_pairs
	fi
}

# ------------------------------------------------------------------ uninstall

if [ "$UNINSTALL" = 1 ]; then
	removed=0
	unlink_tree() { # unlink_tree <directory> [filter: bin|plugin|all]
		local dir="$1" kind="${2:-all}" link name
		say "removing links in $dir that point into $REPO"
		while IFS= read -r link; do
			[ -n "$link" ] || continue
			name="$(basename "$link")"
			if [ "$kind" = bin ] && ! want_bin "$name"; then continue; fi
			if [ "$kind" = plugin ] && ! want_plugin "$name"; then continue; fi
			run rm "$link"
			note "  removed  $name"
			removed=$((removed + 1))
		done <<<"$(ours "$dir")"
	}
	unlink_tree "$BIN" bin
	if [ "$WITH_CONFIG" = 1 ]; then unlink_tree "$CONFIG_DIR"; fi
	if [ "$WITH_SKILLS" = 1 ]; then unlink_tree "$SKILLS_DIR"; fi
	if [ "$WITH_PLUGINS" = 1 ]; then unlink_tree "$PLUGINS_DIR" plugin; fi
	say "done: $removed removed"
	exit 0
fi

# -------------------------------------------------------------------- install

say "installing tools from $REPO into $BIN"
link_tree "$REPO/bin" "$BIN" "gone from bin/"

if [ "$WITH_CONFIG" = 1 ] && [ -d "$REPO/config" ]; then
	say "linking configs from $REPO/config into $CONFIG_DIR"
	link_tree "$REPO/config" "$CONFIG_DIR" "gone from config/"
	# Link OS-specific Ghostty overrides (gitignored platform.conf inside config/ghostty/)
	if [ -d "$REPO/config/ghostty" ]; then
		case "$(uname -s)" in
		Darwin) __ghostty_plat="macos.conf" ;;
		*)      __ghostty_plat="linux.conf" ;;
		esac
		if [ -f "$REPO/config/ghostty/$__ghostty_plat" ]; then
			run ln -sfn "$__ghostty_plat" "$REPO/config/ghostty/platform.conf"
			note "  linked   ghostty/platform.conf -> $__ghostty_plat"
		fi
		unset __ghostty_plat
	fi
fi

if [ "$WITH_SKILLS" = 1 ] && [ -d "$REPO/skills" ]; then
	say "linking skills from $REPO/skills into $SKILLS_DIR"
	link_tree "$REPO/skills" "$SKILLS_DIR" "gone from skills/"
fi

if [ "$WITH_PLUGINS" = 1 ] && [ -d "$REPO/plugins" ]; then
	say "linking plugins from $REPO/plugins into $PLUGINS_DIR"
	link_tree "$REPO/plugins" "$PLUGINS_DIR" "gone from plugins/"
fi

# every lib/ entry with a package.json is a Bun package: its type definitions
# live in node_modules, so the checkout needs them before tsc says anything useful
for pkg in "$REPO"/lib/*/package.json; do
	[ -e "$pkg" ] || continue
	dir="$(dirname "$pkg")"
	name="$(basename "$dir")"
	want_lib "$name" || continue
	# Raycast exists only on macOS; elsewhere its extension is dead weight
	if [ "$name" = raycast ] && [ "$(uname -s)" != Darwin ]; then
		say "  skip     raycast (Raycast is macOS-only)"
		continue
	fi
	if command -v bun >/dev/null 2>&1; then
		say "installing $name dependencies with bun"
		if [ "$DRY_RUN" = 1 ]; then
			say "  would: bun install --cwd $dir"
		else
			(cd "$dir" && bun install --silent)
		fi
	else
		say "  warn     bun is missing — $name will not run"
	fi
done

# an older standalone copy of glab-mrs shadows nothing, but it does confuse
if [ -d "$HOME/.local/lib/glab-mrs" ] && [ "$HOME/.local/lib/glab-mrs" != "$REPO/lib/glab-mrs" ]; then
	say "  note     $HOME/.local/lib/glab-mrs is an older copy; this checkout is the live one now"
fi

# adoc is not part of this checkout: it is its own tool, installed from its
# repository. bun links the binary; the agent skill comes from the same repo
# through gh. Both are skipped when their command is missing — the checkups
# below then say so — and a failed install is a warning, not the end of the
# run: gh may simply not be logged in yet.
if [ "$WITH_ADOC" = 0 ]; then
	:
elif command -v adoc >/dev/null 2>&1; then
	say "  ok       adoc (already installed)"
elif command -v bun >/dev/null 2>&1; then
	say "installing adoc with bun"
	run bun install -g github:pashokitsme/adoc ||
		say "  warn     adoc did not install — run ./install.sh again later"
fi

if [ "$WITH_ADOC" = 1 ] && [ "$WITH_SKILLS" = 1 ] && [ ! -e "$SKILLS_DIR/adoc" ] && command -v gh >/dev/null 2>&1; then
	say "installing the adoc skill with gh"
	run gh skill install pashokitsme/adoc adoc --agent claude-code --scope user --force ||
		say "  warn     the adoc skill did not install — is gh logged in? (gh auth status)"
fi

if [ "$WITH_PRIVATE" = 1 ] && [ "${#PRIVATE_REPOS[@]}" -gt 0 ]; then
	for __entry in "${PRIVATE_REPOS[@]}"; do
		IFS='|' read -r __rname __rurl __rbins __rskills <<<"$__entry"
		install_private_repo "$__rname" "$__rurl" "$__rbins" "$__rskills"
	done
	unset __entry __rname __rurl __rbins __rskills
fi

# ------------------------------------------------------------------- checkups

if [ "${#ONLY_TOOLS[@]}" -eq 0 ]; then
	say "checking what the tools need"
	check() { # check <command> <who needs it>
		if command -v "$1" >/dev/null 2>&1; then
			say "  ok       $1 — $2"
		else
			say "  missing  $1 — $2"
		fi
	}
	check bun "glab-mrs, adoc, avito, drive2, mcz, claude-guard, session-namer"
	check agy "session-namer"
	check glab "glab-mrs"
	check magick "mcz"
	check ffmpeg "mcz"
	check ffprobe "mcz"
	check claude "git-ai-commit"
	check git "git-ai-commit"
	check obscura "ofetch, drive2"
	check shasum "ofetch"
	check prlctl "tauri-win, prl-win-run"
	check cargo "tauri-win"
fi

case ":$PATH:" in
*":$BIN:"*) ;;
*) say "  warn     $BIN is not in PATH" ;;
esac

say "done: $linked linked, $skipped skipped, $pruned pruned"
