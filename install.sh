#!/usr/bin/env bash
# Links every tool in bin/ into $PREFIX/bin (default ~/.local/bin), every
# directory in config/ into $XDG_CONFIG_HOME (default ~/.config), every skill in
# skills/ into ~/.claude/skills, and prepares whatever the multi-file tools in
# lib/ need.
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
#       --no-adoc        Skip installing adoc and its agent skill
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
DRY_RUN=0
FORCE=0
UNINSTALL=0
WITH_CONFIG=1
WITH_SKILLS=1
WITH_ADOC=1
ONLY_TOOLS=()

usage() {
	sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
	case "$1" in
	-n | --dry-run) DRY_RUN=1 ;;
	-f | --force) FORCE=1 ;;
	--uninstall) UNINSTALL=1 ;;
	--no-config) WITH_CONFIG=0 ;;
	--no-skills) WITH_SKILLS=0 ;;
	--no-adoc) WITH_ADOC=0 ;;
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

if [ "${#ONLY_TOOLS[@]}" -gt 0 ]; then
	WITH_CONFIG=0
	WITH_SKILLS=0
	WITH_ADOC=0
	for __t in "${ONLY_TOOLS[@]}"; do
		if [ "$__t" = adoc ]; then
			WITH_ADOC=1
		elif [ ! -e "$REPO/bin/$__t" ]; then
			echo "install: unknown tool '$__t' (not in bin/)" >&2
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
		link="$dst/$name"

		if [ -L "$link" ] && [ "$(readlink "$link")" = "$target" ]; then
			say "  ok       $name (already linked)"
			linked=$((linked + 1))
			continue
		fi

		# anything real on the target name is the user's own copy — do not eat it
		if [ -e "$link" ] && [ ! -L "$link" ]; then
			if [ "$FORCE" != 1 ]; then
				say "  skip     $name — $link exists and is not a link; re-run with --force"
				skipped=$((skipped + 1))
				continue
			fi
			if [ -e "$link.bak" ]; then
				say "  skip     $name — $link.bak is in the way; move it away first"
				skipped=$((skipped + 1))
				continue
			fi
			run mv "$link" "$link.bak"
			note "  saved    $name (kept the old one as $link.bak)"
		fi

		run ln -sfn "$target" "$link"
		note "  linked   $name"
		linked=$((linked + 1))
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

# ------------------------------------------------------------------ uninstall

if [ "$UNINSTALL" = 1 ]; then
	removed=0
	unlink_tree() { # unlink_tree <directory>
		say "removing links in $1 that point into $REPO"
		while IFS= read -r link; do
			[ -n "$link" ] || continue
			run rm "$link"
			note "  removed  $(basename "$link")"
			removed=$((removed + 1))
		done <<<"$(ours "$1")"
	}
	unlink_tree "$BIN"
	if [ "$WITH_CONFIG" = 1 ]; then unlink_tree "$CONFIG_DIR"; fi
	if [ "$WITH_SKILLS" = 1 ]; then unlink_tree "$SKILLS_DIR"; fi
	say "done: $removed removed"
	exit 0
fi

# -------------------------------------------------------------------- install

say "installing tools from $REPO into $BIN"
link_tree "$REPO/bin" "$BIN" "gone from bin/"

if [ "$WITH_CONFIG" = 1 ] && [ -d "$REPO/config" ]; then
	say "linking configs from $REPO/config into $CONFIG_DIR"
	link_tree "$REPO/config" "$CONFIG_DIR" "gone from config/"
fi

if [ "$WITH_SKILLS" = 1 ] && [ -d "$REPO/skills" ]; then
	say "linking skills from $REPO/skills into $SKILLS_DIR"
	link_tree "$REPO/skills" "$SKILLS_DIR" "gone from skills/"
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
	check bun "glab-mrs, adoc, mcz, claude-guard"
	check glab "glab-mrs"
	check magick "mcz"
	check ffmpeg "mcz"
	check ffprobe "mcz"
	check claude "git-ai-commit"
	check git "git-ai-commit"
	check obscura "ofetch"
	check shasum "ofetch"
	check prlctl "tauri-win, prl-win-run"
	check cargo "tauri-win"
fi

case ":$PATH:" in
*":$BIN:"*) ;;
*) say "  warn     $BIN is not in PATH" ;;
esac

say "done: $linked linked, $skipped skipped, $pruned pruned"
