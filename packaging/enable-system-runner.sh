#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
#
# The quick-check runner as a system service, enabled once by the package (no step by hand): the first install and the
# first upgrade that brings this script run it, the postinst (Debian) and the %posttrans (Fedora) alike. The unit is
# WantedBy plugin-hostd.service, so enabling it starts it only where the system plugin-hostd runs: on a desktop,
# where only the user plugin-hostd runs, it never starts. Before this release the preset said `disable`, so an upgrade
# cannot tell that default from an administrator's choice; it enables once, and the marker keeps every later upgrade
# from undoing a `systemctl disable`. A unit the administrator masked stays masked. A failure never fails the
# transaction: it says so on stderr and exits 0.
#
# PLUGIN_QUALIFY_STATE_DIR names the state directory holding the marker (/var/lib/omx).
# PLUGIN_QUALIFY_SYSTEMD_RUN names the directory whose presence means systemd is running (/run/systemd/system).
unit=plugin-qualify-spool-system.service
state="${PLUGIN_QUALIFY_STATE_DIR:-/var/lib/omx}"
marker="$state/system-runner-enabled"

[ -e "$marker" ] && exit 0

# a mask is a link to /dev/null under /etc: read from the files too, so it holds where no systemctl answers
if [ "$(systemctl is-enabled "$unit" 2>/dev/null)" = masked ] || [ "$(readlink "/etc/systemd/system/$unit" 2>/dev/null)" = /dev/null ]; then
	enabled=masked
elif command -v deb-systemd-helper >/dev/null 2>&1; then
	deb-systemd-helper enable "$unit" >/dev/null && enabled=yes
else
	systemctl preset "$unit" >/dev/null 2>&1 && enabled=yes
fi
if [ -z "${enabled:-}" ]; then
	echo "plugin-qualify: could not enable $unit; the next upgrade tries again" >&2
	exit 0
fi
{ mkdir -p "$state" && : >"$marker"; } 2>/dev/null ||
	echo "plugin-qualify: could not leave $marker" >&2

# where the system plugin-hostd already runs the runner starts now, not at its next start
if [ "$enabled" = yes ] && [ -d "${PLUGIN_QUALIFY_SYSTEMD_RUN:-/run/systemd/system}" ] && systemctl -q is-active plugin-hostd.service 2>/dev/null; then
	systemctl start --no-block "$unit" >/dev/null 2>&1 ||
		echo "plugin-qualify: could not start $unit; it starts with plugin-hostd.service" >&2
fi
exit 0
