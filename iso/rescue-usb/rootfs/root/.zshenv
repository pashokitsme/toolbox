# Everything here runs as root. Claude Code refuses --dangerously-skip-permissions
# as root unless it is told it is in a sandbox — this live system is one.
export IS_SANDBOX=1
# Ensure ~/.local/bin (agy, claude, toolbox tools) is on PATH even in
# non-interactive SSH sessions (e.g. `ssh rescue-usb ...`), which skip .zshrc.
export PATH="/root/.local/bin:/root/.bun/bin:$PATH"
