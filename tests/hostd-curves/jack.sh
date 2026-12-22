#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
#
# tests/hostd-curves/jack.sh <test.py>: a test of tests/hostd-curves over jack, in a PipeWire of its own. The script re-runs
# itself in a private user, net, pid and mount namespace with its own /proc, starts pipewire on a private runtime dir (no
# session manager: nodes, ports, links and the dummy driver are the daemon's own), then runs the test, which drives the
# INSTALLED plugin-hostd and reads the graph back. Nothing here touches the PipeWire of the session that runs it, and that
# is checked both ways: before the private pipewire starts, a client on the private runtime dir must find NO daemon (it
# never falls back to the session's socket), and after, it must find this one. (plugin-hostd's tests/jack_e2e.sh, then
# omx-plugins' tests/daemon/jack.sh d116c0f6; plugin-qualification's since the owner ruling of 2026-12-17, a test lives in
# the repository of what it checks: Open-Mixer/plugin-qualification#309.)
set -u

here=$(cd "$(dirname "$0")" && pwd)
test_py=${1:?usage: jack.sh <test.py>}

if [ -z "${JACK_E2E_INSIDE:-}" ]; then
    for f in "${OMX_CLAP_HOST:-/usr/bin/omx-clap-host}" "${PLUGIN_HOSTD:-/usr/bin/plugin-hostd}" "${CURVE_REPLY:?CURVE_REPLY (make test-hostd-curves builds it)}"; do
        # an installed piece missing stops the run by name: exit 1, a red, never a skip
        [ -e "$f" ] || { echo "FAIL missing '$f' (install it from the channel)" >&2; exit 1; }
    done
    unshare --user --map-root-user --net --pid --fork --mount-proc true \
        || { echo "FAIL this host refuses a private user, net and pid namespace with its own /proc: the test cannot run here" >&2; exit 1; }
    exec env JACK_E2E_INSIDE=1 unshare --user --map-root-user --net --pid --fork --mount-proc "$0" "$@"
fi

runtime=$(mktemp -d "${TMPDIR:-/tmp}/pq-hostd-curves.XXXXXX")
export XDG_RUNTIME_DIR=$runtime PIPEWIRE_RUNTIME_DIR=$runtime PULSE_RUNTIME_PATH=$runtime/pulse
unset DBUS_SESSION_BUS_ADDRESS
# pid 1 of the namespace: every process in it dies with this script, the trap only makes it orderly
cleanup() {
    kill -TERM -- -1 2>/dev/null
    wait 2>/dev/null
    rm -rf "${runtime:?}"
}
trap cleanup EXIT
[ "$$" = 1 ] || { echo "not pid 1 of a private pid namespace" >&2; exit 2; }
echo "ok   pid 1 of a private pid namespace"

ip link set lo up

# the wire landed one way: with nothing listening on the private runtime dir, a client must reach no daemon at all
if pw-cli info 0 >/dev/null 2>&1; then echo "FAIL a pipewire answers on $runtime before ours started: the namespace leaks" >&2; exit 1; fi
echo "ok   no pipewire answers on $runtime before ours"

# the default metadata a session manager creates (WirePlumber), where JACK metadata lives: a hosted node's name
mkdir -p "$runtime/config/pipewire/pipewire.conf.d"
echo 'context.objects = [ { factory = metadata args = { metadata.name = default } } ]' \
    >"$runtime/config/pipewire/pipewire.conf.d/default-metadata.conf"
XDG_CONFIG_HOME=$runtime/config pipewire >"$runtime/pw.log" 2>&1 &
for _ in $(seq 50); do [ -S "$runtime/pipewire-0" ] && break; sleep 0.1; done
[ -S "$runtime/pipewire-0" ] || { echo "pipewire did not come up" >&2; cat "$runtime/pw.log" >&2; exit 2; }
# and the other: the daemon clients reach now is the one started here, on the private socket
pw-metadata -n settings 0 clock.force-rate 48000 >/dev/null || { echo "FAIL the private pipewire refused clock.force-rate" >&2; exit 1; }
[ "$(pw-metadata -n settings 0 clock.force-rate 2>/dev/null | grep -o "value:'[0-9]*'")" = "value:'48000'" ] \
    || { echo "FAIL clock.force-rate did not land on the private pipewire" >&2; exit 1; }
echo "ok   private pipewire on $runtime"

python3 -I "$here/$test_py"
