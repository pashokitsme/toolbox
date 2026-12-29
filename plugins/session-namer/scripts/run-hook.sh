#!/usr/bin/env bash
set -euo pipefail

# Hard recursion guard before spawning bun
if [ "${AGY_NAMER_SKIP:-}" = "1" ]; then
  printf '{}\n'
  exit 0
fi

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

find_bun() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
    return 0
  fi
  for candidate in \
    "$HOME/.bun/bin/bun" \
    "$HOME/.local/bin/bun" \
    "/opt/homebrew/bin/bun" \
    "/usr/local/bin/bun"
  do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

if ! BUN="$(find_bun)"; then
  printf '{}\n'
  exit 0
fi

exec "$BUN" run "$DIR/src/hook.ts" "$@"
