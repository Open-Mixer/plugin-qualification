# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
# The INSTALLED plugin-hostd, driven from a test of plugin-qualification: the daemon (/usr/bin/plugin-hostd), its probe and
# the real CLAP worker (omx-clap-host) in both worker slots, a command socket, and the replies the protocol declares by
# name. Nothing here is built from plugin-hostd's source or any sibling checkout: the daemon, the plugins and the oracle's
# headers are the packages the channel serves (owner ruling 2026-12-17, a test lives in the repository of what it checks;
# from omx-plugins' tests/daemon/hostd.py d116c0f6, Open-Mixer/plugin-qualification#309).
#
#   PLUGIN_HOSTD (/usr/bin/plugin-hostd), OMX_CLAP_HOST (/usr/bin/omx-clap-host), PROBE
#   (/usr/bin/plugin-hostd-probe), PLUGIN_HOSTD_PROTOCOL (the declared protocol, /usr/share/plugin-hostd-protocol/plugin-hostd.json)
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time

import plugin_hostd_client  # python3-plugin-hostd-client

EXE = os.environ.get("PLUGIN_HOSTD", "/usr/bin/plugin-hostd")
# the worker of both slots: the test adds CLAP plugins only, so the LV2 slot (mod_host) is named and never started; the
# daemon's fake worker is plugin-hostd-tests, which this repository's CI does not install (the dep-graph gate's release cycle:
# plugin-hostd builds on this package's contract)
WORKER = os.environ.get("OMX_CLAP_HOST", "/usr/bin/omx-clap-host")
PROBE = os.environ.get("PROBE", "/usr/bin/plugin-hostd-probe")
PROTOCOL = os.environ.get("PLUGIN_HOSTD_PROTOCOL", "/usr/share/plugin-hostd-protocol/plugin-hostd.json")
with open(PROTOCOL) as _f:
    DECLARED = json.load(_f)
CODE = {e["name"]: e["code"] for e in DECLARED["errors"]}
READY_LINE = DECLARED["readiness"]["daemon_line"]
CEILING = 60.0
REPLY_TIMEOUT = 10.0


class Fail(Exception):
    pass


def check(cond, what):
    """pre: what names the claim; post: returns when cond holds, raises Fail(what) otherwise"""
    if not cond:
        raise Fail(what)


def resp(name):
    """the reply for a declared error, by its name.
    pre: name is an error the installed protocol declares; post: "resp <its code>"."""
    return "resp %d" % CODE[name]


def wait_for(cond, what, timeout=CEILING, step=0.05):
    """cond's first true value; Fail naming `what` past the timeout (a wait ends on the thing it waits for).
    pre: cond is callable with no argument, timeout > 0; post: a truthy value of cond, or Fail raised."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        v = cond()
        if v:
            return v
        time.sleep(step)
    raise Fail("timed out waiting for " + what)


def free_port():
    """pre: a loopback interface is up; post: a TCP port of 127.0.0.1 that was free when asked"""
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Daemon:
    """the installed daemon on a port of its own with a state of its own; close() ends it"""

    def __init__(self, conf=None, clap_host=None):
        """clap_host: the CLAP worker (default WORKER); mod_host is WORKER, never started (no LV2 plugin is added).
        pre: EXE, WORKER and PROBE are installed; post: the daemon printed its readiness line and both sockets are open,
        or Fail names why not."""
        self.tmp = tempfile.mkdtemp(prefix="pq-hostd-curves.")
        settings = {
            "mod_host": WORKER, "clap_host": clap_host or WORKER, "state_root": self.tmp,
            "backoff_base_ms": 20, "backoff_max_ms": 80, "checkpoint_ms": 600000, "ready_timeout_ms": 20000,
            "rpc_timeout_ms": 10000, "idle_ms": 10,
            "require_pins": 0, "lv2_worker": "mod-host", "pins_dir": "",
            "descriptor_dir": os.path.join(self.tmp, "descriptors"), "probe": PROBE,
            "history_file": os.path.join(self.tmp, "history"),
        }
        settings.update(conf or {})
        self.conf = os.path.join(self.tmp, "plugin-hostd.conf")
        with open(self.conf, "w") as f:
            for k, v in settings.items():
                if v is not None:
                    f.write("%s %s\n" % (k, v))
        self.port, self.fb_port = free_port(), free_port()
        self.out = open(os.path.join(self.tmp, "daemon.out"), "w+")
        self.proc = subprocess.Popen([EXE, "-n", "-p", str(self.port), "-f", str(self.fb_port), "-c", self.conf],
                                     stdout=self.out, stderr=subprocess.STDOUT)
        wait_for(lambda: READY_LINE in self.log().splitlines() or self.proc.poll() is not None, "the readiness line")
        check(READY_LINE in self.log().splitlines(), "the daemon exited before it was ready: " + self.log())
        self.sock = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        self.client = plugin_hostd_client.Client(self.sock, REPLY_TIMEOUT)
        # the controller holds the feedback port as well: the daemon answers a controller that listens to both
        self.fb = socket.create_connection(("127.0.0.1", self.fb_port), timeout=10)
        self.fb.settimeout(None)
        self.events, self.lock = [], threading.Lock()
        threading.Thread(target=self._drain, daemon=True).start()

    def _drain(self):
        """the feedback lines (NUL-ended) are kept in self.events, in order.
        pre: self.fb is connected; post: returns when the feedback socket closes."""
        buf = b""
        while True:
            try:
                c = self.fb.recv(4096)
            except OSError:
                return
            if not c:
                return
            buf += c
            while b"\0" in buf:
                line, buf = buf.split(b"\0", 1)
                with self.lock:
                    self.events.append(line.decode())

    def mark(self):
        """how many feedback lines have arrived: a position to wait_event from.
        pre: none; post: an int >= 0."""
        with self.lock:
            return len(self.events)

    def wait_event(self, prefix, timeout=CEILING, since=0):
        """the first feedback line from position `since` that starts with prefix; Fail when the daemon exits or none comes.
        pre: since <= self.mark(); post: the line, or Fail raised."""
        def find():
            if self.proc.poll() is not None:
                raise Fail("the daemon exited with %s: %s" % (self.proc.returncode, self.log()[-600:]))
            with self.lock:
                for i, e in enumerate(self.events):
                    if i >= since and e.startswith(prefix):
                        return e
            return None
        return wait_for(find, "event '%s' (have %s)" % (prefix, self.events[-8:]), timeout)

    def workers(self):
        """worker_list, parsed: {key: {pid, fmt, state, inst: [instance ids]}}.
        pre: the daemon is running; post: the map, or Fail on a reply of another shape."""
        r = self.send("worker_list")
        parts = r.split()
        check(parts[0] == "resp" and int(parts[1]) == len(parts) - 2, "worker_list shape: " + r)
        out = {}
        for rec in parts[2:]:
            head, insts = rec.rsplit(":", 1)  # the place holds colons: six fields on the left, the instances on the right
            k, pid, fmt, state, _core, _pool, _place = head.split(":", 6)
            ids = [] if insts == "-" else insts.split(",")
            out[k] = {"pid": int(pid), "fmt": fmt, "state": state, "inst": [int(x.rstrip("!")) for x in ids]}
        return out

    def holder(self, inst):
        """(key, worker) of the worker that holds the instance.
        pre: inst was added; post: the pair, or Fail when no worker holds it."""
        for k, w in self.workers().items():
            if inst in w["inst"]:
                return k, w
        raise Fail("no worker holds instance %d" % inst)

    def log(self):
        """pre: the daemon was started; post: everything it printed so far"""
        self.out.flush()
        with open(self.out.name) as f:
            return f.read()

    def send(self, msg, timeout=None):
        """the reply to one command line.
        pre: msg is one line; post: the reply, or Fail when the daemon closed the socket."""
        try:
            return self.client.send(msg, timeout)
        except ConnectionError:
            raise Fail("daemon closed on " + msg)

    def expect(self, msg, expect, timeout=None):
        """pre: msg is one line; post: returns when its reply is exactly `expect`, Fail naming both otherwise"""
        r = self.send(msg, timeout)
        check(r == expect, "%s -> %r, wanted %r" % (msg, r, expect))

    def close(self):
        """pre: none; post: the sockets are closed, the daemon has exited and its state directory is gone"""
        try:
            self.sock.close()
            self.fb.close()
        finally:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
            self.out.close()
            shutil.rmtree(self.tmp, ignore_errors=True)


def run_tests(tests):
    """runs each (name, fn); prints `ok   name` or `FAIL name: why`; the exit status is 1 when any failed.
    pre: tests is a non-empty list; post: 0 when every test passed, 1 otherwise (an empty list is 1: nothing ran)."""
    if not tests:
        print("FAIL no test ran")
        return 1
    bad = 0
    for name, fn in tests:
        try:
            fn()
            print("ok   " + name)
        except Fail as e:
            bad += 1
            print("FAIL %s: %s" % (name, e))
    return 1 if bad else 0
