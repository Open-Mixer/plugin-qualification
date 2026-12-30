#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
#
# The system quick-check runner, installed for real into a booted systemd machine (#153): a first install, an upgrade
# from the package whose preset said `disable`, a removal and a new install, an administrator's mask and disable, and
# the two ways plugin-hostd.service comes up (before the runner's package, or after it). Fedora and Debian, each a
# rootless podman container running systemd as PID 1.
#
#   tools/system-runner-roundtrip.sh <checkout> [<old-commit>] [rpm|deb]      (default: both formats, old = HEAD~1's parent: pass it)
#
# The packages are REDUCED: what is built is this checkout's real scriptlets (the spec's %post .. %postun, debian's
# postinst and postrm), units, preset and enabling script, with stand-ins for what they only name (the sync's timer and
# path units, the trigger script, the runner's program). The full package build is the CI's (tools/install-roundtrip.sh);
# what this proves is what the scriptlets and units DO under systemd. The old package is the same reduction of <old-commit>.
# Needs podman and the network once (the images, tools/system-runner-roundtrip/Containerfile.*). Exit 0 when every check holds.
set -uo pipefail

if [ "${1:-}" = "--inner" ]; then
  # ---------------------------------------------------------------------------------------------------------------
  # inside the machine: $2 = rpm|deb, /new and /old are the two trees' packaging, /work is scratch
  fmt=$2
  U=plugin-qualify-spool-system.service
  fails=0
  check() { local what=$1; shift; if "$@" >/dev/null 2>&1; then echo "ok    [$fmt] $what"; else echo "FAIL  [$fmt] $what"; fails=$((fails + 1)); fi; }
  absent() { ! "$@"; }
  enabled() { [ "$(systemctl is-enabled "$U" 2>/dev/null)" = enabled ]; }
  disabled() { [ "$(systemctl is-enabled "$U" 2>/dev/null)" = disabled ]; }
  masked() { [ "$(systemctl is-enabled "$U" 2>/dev/null)" = masked ]; }
  active() { systemctl -q is-active "$U"; }
  pid() { systemctl show -p MainPID --value "$U"; }
  wait_active() { for _ in $(seq 1 40); do active && return 0; sleep 0.25; done; return 1; }
  wait_inactive() { for _ in $(seq 1 40); do active || return 0; sleep 0.25; done; return 1; }
  say() { printf '\n== [%s] %s\n' "$fmt" "$*"; }

  # plugin-hostd.service as the system service of a Zynthian: a program that runs; started by hand where a test says
  cat > /etc/systemd/system/plugin-hostd.service <<'E'
[Service]
ExecStart=/usr/bin/sleep infinity
E
  systemctl daemon-reload
  hostd_up() { systemctl start plugin-hostd.service; }
  hostd_down() { systemctl stop plugin-hostd.service; }

  # a reduced package of one tree: $1 = tree (/new or /old), $2 = version, result in /work/pkg-$2.$fmt
  build() {
    local tree=$1 ver=$2 root=/work/root-$2 lib=usr/lib/plugin-qualify
    [ "$fmt" = rpm ] && lib=usr/libexec/plugin-qualify # %{_libexecdir}
    rm -rf "$root"
    install -d "$root/usr/lib/systemd/system" "$root/usr/lib/systemd/system-preset" "$root/usr/lib/systemd/user" "$root/usr/lib/systemd/user-preset" "$root/usr/bin" "$root/$lib"
    cp "$tree"/packaging/systemd/plugin-qualify-sync.service "$tree"/packaging/systemd/plugin-qualify-sync.timer "$tree/packaging/systemd/$U" "$root/usr/lib/systemd/system/"
    printf '[Path]\nPathChanged=/nonexistent\n[Install]\nWantedBy=paths.target\n' > "$root/usr/lib/systemd/system/plugin-qualify-sync.path"
    cp "$tree/packaging/systemd/80-plugin-qualify.preset" "$root/usr/lib/systemd/system-preset/"
    cp "$tree/packaging/systemd/plugin-qualify-spool.service" "$root/usr/lib/systemd/user/"
    cp "$tree/packaging/systemd/80-plugin-qualify-user.preset" "$root/usr/lib/systemd/user-preset/80-plugin-qualify.preset"
    printf 'setInterval(function () {}, 100000);\n' > "$root/usr/bin/plugin-qualify-spool"; chmod 755 "$root/usr/bin/plugin-qualify-spool"
    printf '#!/bin/sh\nexit 0\n' > "$root/$lib/trigger-scan"; chmod 755 "$root/$lib/trigger-scan"
    [ ! -f "$tree/packaging/enable-system-runner.sh" ] || install -m 0755 "$tree/packaging/enable-system-runner.sh" "$root/$lib/enable-system-runner"
    if [ "$fmt" = rpm ]; then
      local spec=/work/mini-$ver.spec has_script=0
      [ -f "$tree/packaging/enable-system-runner.sh" ] && has_script=1
      {
        printf 'Name: plugin-qualification\nVersion: %s\nRelease: 1\nSummary: reduced\nLicense: GPL-3.0-or-later\nBuildArch: noarch\n' "$ver"
        printf '%%global tool plugin-qualify\n%%global plugin_dirs /usr/lib/lv2\n%%global debug_package %%{nil}\nAutoReqProv: no\n%%description\nreduced\n'
        printf '%%install\ncp -a %s/. %%{buildroot}/\n' "$root"
        [ $has_script = 0 ] || printf 'install -d %%{buildroot}/var/lib/omx\n'
        # the real scriptlets, verbatim: from %post up to %files
        sed -n '/^%post$/,/^%files$/{/^%files$/!p}' "$tree/packaging/plugin-qualification.spec"
        printf '%%files\n/usr/lib/systemd/system/*\n/usr/lib/systemd/system-preset/*\n/usr/lib/systemd/user/*\n/usr/lib/systemd/user-preset/*\n/usr/bin/plugin-qualify-spool\n/%s/*\n' "$lib"; printf ''
        grep -q 'ghost /var/lib/omx/system-runner-enabled' "$tree/packaging/plugin-qualification.spec" && printf '%%ghost /var/lib/omx/system-runner-enabled\n'
      } > "$spec"
      rpmbuild -bb --define "_topdir /work/rpmbuild" --define "_unitdir /usr/lib/systemd/system" "$spec" >"/work/build-$ver.log" 2>&1 || { tail -20 "/work/build-$ver.log"; exit 2; }
      cp /work/rpmbuild/RPMS/noarch/plugin-qualification-"$ver"-1*.rpm "/work/pkg-$ver.rpm"
    else
      install -d "$root/DEBIAN" "$root/usr/share/doc/plugin-qualification"
      printf 'Package: plugin-qualification\nVersion: %s\nArchitecture: all\nMaintainer: n <n@example.org>\nDescription: reduced\n' "$ver" > "$root/DEBIAN/control"
      for f in postinst postrm; do
        sed '/^#DEBHELPER#$/d' "$tree/debian/plugin-qualification.$f" > "$root/DEBIAN/$f"; chmod 755 "$root/DEBIAN/$f"
      done
      dpkg-deb --root-owner-group --build "$root" "/work/pkg-$ver.deb" >/dev/null
    fi
  }
  add() { if [ "$fmt" = rpm ]; then rpm -Uvh --force --define "_pkgverify_level none" "/work/pkg-$1.rpm" >/work/add.log 2>&1; else dpkg -i "/work/pkg-$1.deb" >/work/add.log 2>&1; fi || { tail -20 /work/add.log; return 1; }; }
  del() { if [ "$fmt" = rpm ]; then rpm -e plugin-qualification; else dpkg -r plugin-qualification; fi >/work/del.log 2>&1; }
  wipe() { # the machine as it was before any package of the runner
    systemctl stop "$U" plugin-hostd.service >/dev/null 2>&1
    del >/dev/null 2>&1; [ "$fmt" = rpm ] || dpkg -P plugin-qualification >/dev/null 2>&1
    systemctl unmask "$U" >/dev/null 2>&1; rm -f /var/lib/omx/system-runner-enabled /etc/systemd/system/"$U"; rm -rf /etc/systemd/system/plugin-hostd.service.wants
    systemctl daemon-reload
  }
  mkdir -p /work /var/lib/omx
  # a container image's policy-rc.d (exit 101) forbids every service start by a maintainer script; a machine has none
  rm -f /usr/sbin/policy-rc.d
  say "build the reduced packages"
  build /old 0.28.1 && build /new 0.28.2 || exit 2

  say "first install, the system plugin-hostd running"
  wipe; hostd_up
  add 0.28.2 || exit 2
  check "the unit is enabled by the install" enabled
  wait_active; check "and runs at once: plugin-hostd.service is running" active
  check "wanted by plugin-hostd.service, in no target of its own" test -L "/etc/systemd/system/plugin-hostd.service.wants/$U"
  check "the preset or the helper left no multi-user.target link" absent test -e "/etc/systemd/system/multi-user.target.wants/$U"
  p=$(pid); systemctl restart plugin-hostd.service; wait_active
  check "a restart of plugin-hostd.service restarts the runner (PartOf)" test "$(pid)" != "$p" -a "$(pid)" != 0
  hostd_down; wait_inactive; check "a stop of plugin-hostd.service stops the runner" absent active

  say "a desktop: the system plugin-hostd is not running"
  wipe
  add 0.28.2 || exit 2
  check "the unit is enabled" enabled
  sleep 1; check "and does not run" absent active
  hostd_up; wait_active; check "it runs when the system plugin-hostd starts later (the other install order)" active

  say "the other order: plugin-hostd installed first, its service enabled and started at boot, then this package"
  wipe; hostd_up
  add 0.28.2 || exit 2
  wait_active; check "the runner runs beside the running plugin-hostd" active

  say "an upgrade from the package whose default was disabled"
  wipe; hostd_up
  add 0.28.1 || exit 2
  check "the old package leaves it disabled" disabled
  check "and not running" absent active
  add 0.28.2 || exit 2
  check "the upgrade enables it, once" enabled
  wait_active; check "and starts it where plugin-hostd runs" active
  p=$(pid); add 0.28.2 || exit 2; sleep 1
  check "a running runner is restarted by the next upgrade onto the new version" test "$(pid)" != "$p" -a "$(pid)" != 0

  say "an administrator's choice is kept"
  systemctl disable "$U" >/dev/null 2>&1; systemctl stop "$U"
  add 0.28.2 || exit 2
  check "a disable survives the next upgrade" disabled
  wipe; hostd_up
  add 0.28.1 || exit 2
  systemctl mask "$U" >/dev/null 2>&1
  add 0.28.2 || exit 2
  check "a mask survives the upgrade" masked
  check "and nothing runs" absent active

  say "remove, then install again"
  wipe; hostd_up
  add 0.28.2 || exit 2
  wait_active; check "installed: enabled" enabled
  del
  check "removed: no marker left" absent test -e /var/lib/omx/system-runner-enabled
  check "removed: not enabled" absent test -L "/etc/systemd/system/plugin-hostd.service.wants/$U"
  add 0.28.2 || exit 2
  check "installed again: enabled again" enabled
  wait_active; check "and running" active

  say "an out-of-memory kill of a check leaves the runner alive"
  wipe; hostd_up
  add 0.28.2 || exit 2
  wait_active
  check "the unit carries OOMPolicy=continue" test "$(systemctl show -p OOMPolicy --value "$U")" = continue
  check "no MemoryHigh: a throttled check would stall to its budget and end as a timeout, not a memory refusal" test "$(systemctl show -p MemoryHigh --value "$U")" = infinity
  # the runner stand-in does what the real one does with a check: starts it as a child inside the unit's cgroup, sees how it ended,
  # goes on. The limits are lowered by a drop-in so the child reaches them in seconds (the policy is what is tested, not the size).
  cat > /usr/bin/plugin-qualify-spool <<'E2'
const { spawn } = require("node:child_process");
const fs = require("node:fs");
let runs = 0;
function once() {
  runs++;
  const c = spawn("node", ["-e", "const b = []; for (;;) b.push(Buffer.alloc(20e6, 1))"], { stdio: "ignore" });
  c.on("close", (code, sig) => fs.appendFileSync("/work/oom.log", `${runs} ${code} ${sig}\n`));
}
once();
setInterval(() => {}, 100000);
E2
  mkdir -p "/etc/systemd/system/$U.d"
  printf '[Service]\nMemoryMax=300M\n' > "/etc/systemd/system/$U.d/oom.conf"
  rm -f /work/oom.log; systemctl daemon-reload; systemctl restart "$U"; sleep 0.5; p=$(pid)
  for _ in $(seq 1 60); do [ -s /work/oom.log ] && break; sleep 0.5; done
  sleep 3
  check "the check that exceeded the limit was killed by the kernel (SIGKILL)" grep -q ' null SIGKILL$' /work/oom.log
  check "the runner is still active, the same process, not restarted" test "$(pid)" = "$p" -a "$(systemctl show -p NRestarts --value "$U")" = 0
  check "and the check was not started again by itself: one end, no endless retry" test "$(wc -l < /work/oom.log)" = 1
  rm -rf "/etc/systemd/system/$U.d"

  wipe
  echo
  [ $fails -eq 0 ] && echo "system-runner-roundtrip [$fmt]: every check holds" || echo "system-runner-roundtrip [$fmt]: $fails check(s) FAILED"
  exit $((fails > 0))
fi

# ---------------------------------------------------------------------------------------------------------------------
# on the host: the images, the machines, the trees
src=$(readlink -f "${1:?usage: system-runner-roundtrip.sh <checkout> <old-commit> [rpm|deb]}")
old=${2:?the commit the old package is (the one whose preset says disable)}
formats=${3:-"rpm deb"}
here=$(dirname "$(readlink -f "$0")")
work=$(mktemp -d /var/tmp/system-runner-rt.XXXXXX)
trap 'for c in $(podman ps -aq --filter "name=omx-sr-$$"); do podman rm -f "$c" >/dev/null 2>&1; done; rm -rf "$work"' EXIT
git -C "$src" archive "$old" packaging debian | { mkdir "$work/old" && tar -x -C "$work/old"; }
tar -C "$src" -cf - packaging debian | { mkdir "$work/new" && tar -x -C "$work/new"; }
rc=0
for fmt in $formats; do
  case $fmt in rpm) img=omx-sr-fed:1; file=Containerfile.fedora;; deb) img=omx-sr-deb:1; file=Containerfile.debian;; *) echo "format $fmt"; exit 2;; esac
  podman image exists "$img" || podman build -q -t "$img" -f "$here/system-runner-roundtrip/$file" "$here/system-runner-roundtrip" >/dev/null || exit 2
  name=omx-sr-$$-$fmt
  podman run -d --name "$name" --systemd=always -v "$work/old:/old:ro,Z" -v "$work/new:/new:ro,Z" -v "$here/system-runner-roundtrip.sh:/roundtrip.sh:ro,Z" "$img" /usr/lib/systemd/systemd >/dev/null || exit 2
  for _ in $(seq 1 60); do podman exec "$name" systemctl is-system-running 2>/dev/null | grep -qE 'running|degraded' && break; sleep 0.5; done
  podman exec "$name" bash /roundtrip.sh --inner "$fmt" || rc=1
  podman rm -f "$name" >/dev/null 2>&1
done
exit $rc
