#!/usr/bin/env bash
# Runs inside the unpacked SystemRescue root — build.sh chroots into it.
#   chroot.sh PACKAGES_FILE [PACMAN_OPTION…]
# Every edit of a SystemRescue file first checks the file still looks the way
# this script expects, and stops the build if not: a new SystemRescue release
# must fail loudly rather than ship an image that silently lacks a change.
set -euo pipefail
packages_file=$1
shift
pacman_opts=("$@")
export HOME=/root

say() { printf '  -> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

say "pacman: archive snapshot only"
# every server must be a dated Arch Linux Archive path (…/repos/YYYY/MM/DD/…);
# SystemRescue lists archive.archlinux.org and its mirrors
servers=$(pacman-conf --repo=extra Server)
[ -n "$servers" ] || die "pacman has no server for [extra]"
if grep -qvE '^https://[^/]+/repos/[0-9]{4}/[0-9]{2}/[0-9]{2}/' <<<"$servers"; then
	die "pacman does not point at a dated archive snapshot: $servers"
fi

say "mirrors: Russian ones first for rolling Arch, one more archive mirror for the snapshot"
# No Russian mirror carries the Arch Linux Archive, so the snapshot only gains
# mirror.surf as a fallback after SystemRescue's own; pacman moves on to the
# next server when one fails. The rolling list (pacman-rolling.conf) gets the
# Russian mirrors from archlinux.org's mirror status ahead of SystemRescue's.
snapshot=/etc/pacman.d/mirrorlist-snapshot
date=$(grep -m1 -oE '/repos/[0-9]{4}/[0-9]{2}/[0-9]{2}/' "$snapshot") ||
	die "$snapshot: no dated archive server to take the snapshot date from"
# shellcheck disable=SC2016 # $repo and $arch are pacman's to expand
printf 'Server = https://mirror.surf/archlinux-archive%s$repo/os/$arch\n' "$date" >>"$snapshot"
ru_mirrors=(
	https://mirror.yandex.ru/archlinux
	https://mirror.truenetwork.ru/archlinux
	https://mirror.nw-sys.ru/archlinux
	https://mirror.kpfu.ru/archlinux
	https://repository.su/archlinux
	https://mirror.cachy-arch.ru/archlinux
	https://ru.mirrors.cicku.me/archlinux
	https://mirror.kamtv.ru/archlinux
)
rolling=/etc/pacman.d/mirrorlist
[ -f "$rolling" ] || die "$rolling is missing"
{
	echo "# Russian mirrors first (rescue-usb)"
	# shellcheck disable=SC2016 # $repo and $arch are pacman's to expand
	printf 'Server = %s/$repo/os/$arch\n' "${ru_mirrors[@]}"
	cat "$rolling"
} >"$rolling.new"
mv "$rolling.new" "$rolling"

say "installing packages"
# SystemRescue downloads through curl (XferCommand), whose progress meter fills
# a build log with hundreds of lines; the build uses a copy of pacman.conf with
# a quiet curl, and the image keeps the meter — it is pacman's only progress bar
quiet_conf=/var/tmp/rescue-usb/pacman-quiet.conf
sed 's|^\(XferCommand = .*/curl\) |\1 --silent --show-error --retry 5 --retry-all-errors --connect-timeout 15 --speed-limit 10000 --speed-time 30 |' /etc/pacman.conf >"$quiet_conf"
grep -q '^XferCommand = .*/curl --silent --show-error ' "$quiet_conf" ||
	die "/etc/pacman.conf: no curl XferCommand to quiet down"
pacman_opts+=(--config "$quiet_conf")
mapfile -t packages < <(grep -v '^\s*\(#\|$\)' "$packages_file")
pacman "${pacman_opts[@]}" -Sy --noconfirm
# --ask 4 says yes to replacing a conflicting package (mesa-minimal by mesa),
# which --noconfirm alone would refuse
pacman "${pacman_opts[@]}" -S --needed --noconfirm --ask 4 "${packages[@]}"

say "helix answers to hx, and zed to zed (Arch names them helix and zeditor)"
[ -x /usr/bin/helix ] || die "/usr/bin/helix is missing"
ln -sf /usr/bin/helix /usr/local/bin/hx
[ -x /usr/bin/zeditor ] || die "/usr/bin/zeditor is missing"
ln -sf /usr/bin/zeditor /usr/local/bin/zed

say "MIME associations: Zed for text, config, and source files"
[ -f /usr/share/applications/dev.zed.Zed.desktop ] || die "dev.zed.Zed.desktop is missing"
mimeapps=/root/.config/mimeapps.list
[ -f "$mimeapps" ] || die "$mimeapps is missing"
grep -q '^\[Default Applications\]' "$mimeapps" || die "$mimeapps: missing [Default Applications]"
grep -q '^\[Added Associations\]' "$mimeapps" || die "$mimeapps: missing [Added Associations]"
zed_mimes=(
	text/plain
	text/markdown
	text/x-markdown
	text/css
	text/csv
	text/tab-separated-values
	text/javascript
	text/typescript
	text/jsx
	text/tsx
	text/xml
	text/yaml
	text/x-yaml
	text/x-toml
	text/x-shellscript
	text/x-python
	text/x-python3
	text/x-csrc
	text/x-chdr
	text/x-c++src
	text/x-c++hdr
	text/x-c
	text/x-c++
	text/rust
	text/x-rust
	text/x-go
	text/x-java
	text/x-csharp
	text/x-kotlin
	text/x-swift
	text/x-ruby
	text/x-php
	text/x-lua
	text/x-sql
	text/x-diff
	text/x-patch
	text/x-makefile
	text/x-cmake
	text/x-dockerfile
	text/x-log
	text/x-ini
	text/x-systemd-unit
	text/x-config
	text/x-scss
	text/x-sass
	text/x-less
	application/json
	application/xml
	application/yaml
	application/x-yaml
	application/toml
	application/javascript
	application/x-javascript
	application/typescript
	application/x-shellscript
	application/x-sh
	application/x-zerosize
	application/x-ruby
	application/x-perl
	application/x-php
	application/sql
	application/x-desktop
	application/x-awk
	application/x-sed
	application/x-wine-extension-ini
)
{
	echo "[Default Applications]"
	awk '/^\[Default Applications\]/{f=1;next} /^\[/{f=0} f && NF' "$mimeapps"
	printf '%s=dev.zed.Zed.desktop\n' "${zed_mimes[@]}"
	echo
	echo "[Added Associations]"
	awk '/^\[Added Associations\]/{f=1;next} /^\[/{f=0} f && NF' "$mimeapps"
	printf '%s=dev.zed.Zed.desktop;\n' "${zed_mimes[@]}"
} >"$mimeapps.new"
mv "$mimeapps.new" "$mimeapps"

say "services"
systemctl enable tailscaled.service sshd.service avahi-daemon.service rescue-usb-smoke.service
grep -q 'rescue-usb' /etc/hosts || printf '127.0.1.1        rescue-usb\n' >>/etc/hosts

say "ssh: key-only access and strict permissions"
grep -q '^Include /etc/ssh/sshd_config\.d/\*\.conf' /etc/ssh/sshd_config ||
	die "/etc/ssh/sshd_config: missing Include /etc/ssh/sshd_config.d/*.conf"
chmod 700 /root/.ssh
chmod 600 /root/.ssh/authorized_keys
ssh_tmp=$(mktemp -d)
ssh-keygen -q -t ed25519 -N "" -f "$ssh_tmp/host_key"
sshd -t -h "$ssh_tmp/host_key"
rm -rf "$ssh_tmp"

say "firewall: accept tailscale0, SSH (22/tcp), and mDNS (5353/udp)"
for f in /etc/iptables/iptables.rules /etc/iptables/ip6tables.rules; do
	grep -qx -- '-A INPUT -j LOGDROP' "$f" || die "$f: no '-A INPUT -j LOGDROP' to insert before"
	sed -i 's/^-A INPUT -j LOGDROP$/-A INPUT -i tailscale0 -j ACCEPT\n-A INPUT -p tcp --dport 22 -m conntrack --ctstate NEW -j ACCEPT\n-A INPUT -p udp --dport 5353 -j ACCEPT\n&/' "$f"
done

say "XFCE: terminal is rescue-terminal"
x=/root/.config/xfce4
grep -q '^WebBrowser=' "$x/helpers.rc" || die "$x/helpers.rc looks different"
printf 'TerminalEmulator=custom-TerminalEmulator\n' >>"$x/helpers.rc"
launcher=$(grep -l '^Exec=xfce4-terminal$' "$x"/panel/launcher-*/*.desktop) ||
	die "no panel launcher runs xfce4-terminal"
sed -i -e 's|^Exec=xfce4-terminal$|Exec=/usr/local/bin/rescue-terminal|' \
	-e 's|^Name=Xfce Terminal$|Name=Terminal|' "$launcher"
kb="$x/xfconf/xfce-perchannel-xml/xfce4-keyboard-shortcuts.xml"
grep -q 'value="xfce4-terminal"' "$kb" || die "$kb: no xfce4-terminal shortcut"
sed -i 's|value="xfce4-terminal"|value="exo-open --launch TerminalEmulator"|' "$kb"

say "bun, baseline build"
# Arch's bun needs AVX2, which old CPUs (and Rosetta) lack; a rescue stick meets
# old CPUs. Checked against the SHASUMS256.txt of the same release.
bun_url=https://github.com/oven-sh/bun/releases/latest/download
bun_tmp=$(mktemp -d)
curl -fsSL -o "$bun_tmp/bun-linux-x64-baseline.zip" "$bun_url/bun-linux-x64-baseline.zip"
curl -fsSL -o "$bun_tmp/SHASUMS256.txt" "$bun_url/SHASUMS256.txt"
(cd "$bun_tmp" && grep ' bun-linux-x64-baseline.zip$' SHASUMS256.txt | sha256sum --quiet -c -) ||
	die "bun-linux-x64-baseline.zip does not match SHASUMS256.txt"
bsdtar -xf "$bun_tmp/bun-linux-x64-baseline.zip" -C "$bun_tmp"
install -m 0755 "$bun_tmp/bun-linux-x64-baseline/bun" /usr/local/bin/bun
ln -sf bun /usr/local/bin/bunx
rm -rf "$bun_tmp"
bun --version

say "Claude Code"
curl -fsSL https://claude.ai/install.sh | bash
/root/.local/bin/claude --version

say "Antigravity CLI (agy)"
# Save .zshrc: the installer's `agy install` step appends PATH exports that
# /root/.zshenv and config/zsh/zshrc already handle cleanly.
cp /root/.zshrc /var/tmp/rescue-usb/zshrc.orig
curl -fsSL https://antigravity.google/cli/install.sh | bash
mv /var/tmp/rescue-usb/zshrc.orig /root/.zshrc
/root/.local/bin/agy --version

say "toolbox"
(cd /root/toolbox && PATH="/root/.local/bin:/root/.bun/bin:$PATH" ./install.sh --no-adoc)

say "cleaning caches (package databases stay)"
rm -rf /var/cache/pacman/pkg/* /root/.cache /root/.bun/install/cache
