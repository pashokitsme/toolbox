# session-namer

Antigravity plugin + CLI (macOS / Linux) for automatic session naming with live status glyphs:

```text
<Status Glyph> <Project>: <Goal> [– <Current Step>]
```

Simple single-topic sessions keep a single `<Goal>` title; long/multi-phase/GSD sessions automatically add `– <Current Step>` while keeping `<Goal>` stable on the left.

Default status glyphs (Nerd Font v3, customizable via `statusEmoji` in `~/.gemini/session-namer/config.json`):

- `󰁪` (`U+F006A`, `nf-md-autorenew`) **Running** — active agent turn (`PreInvocation`, `PostToolUse(ask_question)`, or `Stop` with `fullyIdle: false`, 0 LLM).
- `󰋖` (`U+F02D6`, `nf-md-help`) **Ask** — quick reply (~10s: yes/no, option A/B, "commit?", short input, blocker, or live `PreToolUse(ask_question)` dialog).
- `󱈸` (`U+F1238`, `nf-md-exclamation_thick`) **Review** — deep review/check (5+ min: diff/MR, UI visual check, hardware test, plan/report).
- `` (`U+F42E`, `nf-oct-check`) **Done** — finished / answered cleanly, no mandatory user action left.

## Configuration

- **Project shorthands** (`~/.gemini/project-shorthands.json`): optional hint list the classifier chooses from (falling back to inventing a short code when none matches):

```json
{
  "shorthands": [
    { "shorthand": "App", "matches": "Main product repo" },
    { "shorthand": "Infra", "matches": "Servers, networking, dotfiles" },
    { "shorthand": "AI", "matches": "LLMs, prompts, agents" }
  ]
}
```

- **Settings** (`~/.gemini/session-namer/config.json`): model (`gemini-helium-low`), language, `statusEmoji`, `finalizeTurn`, `slidingWindowUserMsgs`.
- **Runtime state & logs**: kept outside the plugin checkout in `~/.gemini/session-namer/` (overridable with `SESSION_NAMER_DATA_DIR`).

## Manual-Edit Protection

- Editing only `<Summary>` while keeping `<Emoji> <Project>: <Summary>` locks the project + summary while continuing to update the live status emoji.
- Renaming a chat to arbitrary text without the format permanently locks it from automated updates (`session-namer --unlock <id>` to re-enable).

## CLI

Run `session-namer --help` for full CLI usage (`--status`, `--reformat`, `--batch-rename`, `--unlock`, `--rollback`, `--cache-ls`).
