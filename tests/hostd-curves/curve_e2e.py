# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
# The real omx-comp, omx-eq8 and omx-eq32 behind the INSTALLED plugin-hostd, over jack in a PipeWire of its own
# (tests/hostd-curves/jack.sh builds the namespace): curve_bind and curve_points on real instances through the daemon, the
# reply being omx_curve_points over the param_get values, bit for bit (tests/hostd-curves/curve_reply.c is the oracle).
# It was the real-worker job of plugin-hostd's CI (tests/jack_e2e.py there), which skipped itself when omx-plugins was not
# installed, then omx-plugins' tests/daemon/curve_e2e.py (d116c0f6). It checks the plugins in the host, downstream of both,
# so it lives here (owner ruling 2026-12-17, a test lives in the repository of what it checks;
# Open-Mixer/plugin-qualification#309). Every piece is an installed package of the channel, never a sibling checkout, and
# a plugin that is not installed fails the run by name.
#
#   OMX_CLAP_HOST (/usr/bin/omx-clap-host), CURVE_REPLY (the oracle built by `make test-hostd-curves`), OMX_PLUGINS_CLAP_DIR,
#   OMX_PLUGINS_DECLARATIONS, CURVE_RATE (the oracle's rate, the graph's 48000), PLUGIN_HOSTD (hostd.py)
import os, re, signal, subprocess, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hostd import Daemon, Fail, check, resp, run_tests, wait_for
from plugin_hostd_protocol import clap_address  # the protocol's codec of a plugin's address

CLAP_HOST = os.environ.get("OMX_CLAP_HOST", "/usr/bin/omx-clap-host")
TESTS = []


def test(fn):
    """pre: fn takes no argument; post: fn is registered in TESTS and returned unchanged"""
    TESTS.append((fn.__name__, fn))
    return fn


def links():
    """every port of the graph, by name.
    pre: pw-link reaches the private pipewire; post: the set of port names (and "")."""
    out = subprocess.run(["pw-link", "-o"], capture_output=True, text=True, timeout=10).stdout
    out += subprocess.run(["pw-link", "-i"], capture_output=True, text=True, timeout=10).stdout
    return set(out.split("\n"))


def daemon(**kw):
    """pre: the previous test's daemon is closed; post: a Daemon whose CLAP worker is the real omx-clap-host"""
    # the previous test's workers leave the graph a moment after they exit; a client of the same name would be renamed
    wait_for(lambda: not any(l.startswith("effect_") for l in links()), "the graph to hold no effect_ port", 10)
    return Daemon(clap_host=CLAP_HOST, **kw)


# omx-plugins' CLAP bundles (omx-plugins-clap) and the oracle of curve_points' reply (tests/hostd-curves/curve_reply.c)
OMX_CLAP_DIR = os.environ.get("OMX_PLUGINS_CLAP_DIR", "/usr/lib/clap")
CURVE_REPLY = os.environ["CURVE_REPLY"]
CURVE_RATE = os.environ.get("CURVE_RATE", "48000")
# the shape each value of omx-eq8's and omx-eq32's band type selects, by its place in omx-dsp's CURVE_SHAPES: peaking, the
# two shelves, notch, the two allpasses
EQ_SHAPES = [1, 2, 3, 6, 8, 9]
GRAMMAR = os.environ.get("PLUGIN_HOSTD_GRAMMAR", "/usr/share/plugin-hostd-protocol/plugin-hostd-protocol.abnf")


def curve_shape_words():
    """the words a curve_bind line spells the shapes with, from the installed protocol's grammar and never typed here: the
    oracle is built from another package (omx-dsp), whose words change in a release of its own.
    pre: GRAMMAR is installed; post: the alternatives of its curve-shape rule, in CURVE_SHAPES' order, or Fail"""
    with open(GRAMMAR) as f:
        rule = re.search(r"^curve-shape +=((?:.*\n)(?:[ \t]+.*\n)*)", f.read(), re.M)
    words = re.findall(r'"([^"]+)"', rule.group(1)) if rule else []
    check(len(words) > max(EQ_SHAPES), "%s declares the shapes in curve-shape: %r" % (GRAMMAR, words))
    return words


def omx_uri(name, ident):
    """pre: <OMX_CLAP_DIR>/<name>.clap holds org.openmixer.<ident>; post: its address in the protocol's codec"""
    return clap_address("%s/%s.clap" % (OMX_CLAP_DIR, name), "org.openmixer.%s" % ident)


OMX_DECLARATIONS = os.environ.get("OMX_PLUGINS_DECLARATIONS", "/usr/share/omx-contract/contract.d/omx-plugins/plugins")


def clap_ids(name):
    """a CLAP parameter is reached by its id: each control's symbol to it, from the plugin's installed declaration.
    pre: omx-plugins-contract installed <name>.json; post: {symbol: id} for every control that has an id."""
    import json
    with open(os.path.join(OMX_DECLARATIONS, name + ".json")) as f:
        return {c["symbol"]: str(c["id"]) for c in json.load(f)["controls"] if "id" in c}


def curve_oracle(kind, family, points, terms, values):
    """omx_curve_points over the values param_get_many read, the band type resolved as the worker resolves it.
    pre: values holds every term's symbol; post: the reply curve_points must give, or Fail when the oracle refused."""
    words = []
    for role, sym, unit, shapes in terms:
        v = values[sym]
        shape = ""
        if shapes and role.startswith("band_type"):
            k = int(round(float(v)))
            check(0 <= k < len(EQ_SHAPES), "%s is a band type the test knows: %s" % (sym, v))
            shape = "@%d" % EQ_SHAPES[k]
        words.append("%s=%s%s%s" % (role, v, ":" + unit if unit else "", shape))
    out = subprocess.run([CURVE_REPLY, kind, family, CURVE_RATE, str(points)] + words, capture_output=True, text=True,
                         timeout=10)
    check(out.returncode == 0, "curve_reply read the request: %s" % out.stderr)
    return out.stdout.strip()


def bind_line(inst, display, kind, family, terms):
    """pre: terms are (role, symbol, unit, shapes); post: the curve_bind command line binding them"""
    return "curve_bind %d %d %s %s " % (inst, display, kind, family) + " ".join(
        "%s=%s%s%s" % (role, sym, ":" + unit if unit else "", "@" + shapes if shapes else "") for role, sym, unit, shapes in terms)


def values_of(d, inst, terms):
    """pre: inst is added on d; post: {symbol: value as param_get_many wrote it}, or Fail on a refusal"""
    syms = [sym for _, sym, _, _ in terms]
    r = d.send("param_get_many %d %s" % (inst, " ".join(syms)))
    check(r.startswith("resp 0 "), "param_get_many of the bound symbols -> %r" % r)
    return dict(zip(syms, r.split()[2:]))


@test
def omx_eq_and_omx_comp_curves_are_omx_curve_points_over_their_values_and_survive_a_kill():
    """curve_bind and curve_points on real instances through the daemon: the reply is omx_curve_points over the
    param_get values, bit for bit as written; a 32-band binding in three lines answers as one; the binding comes back
    with the worker after a SIGKILL; each refusal by its code"""
    for n in ("omx-comp", "omx-eq8", "omx-eq32"):
        # a plugin omx-plugins-clap installs that is missing fails the run by name, never a skip (the plugin-hostd test this
        # descends from skipped itself)
        check(os.path.exists(os.path.join(OMX_CLAP_DIR, n + ".clap")), "%s.clap is not installed (omx-plugins-clap)" % n)
    d = daemon()
    shape_words = curve_shape_words()
    eq_shapes = "|".join(shape_words[k] for k in EQ_SHAPES)
    comp_id, eq8_id, eq32_id = clap_ids("omx-comp"), clap_ids("omx-eq8"), clap_ids("omx-eq32")
    try:
        d.expect("add %s 0" % omx_uri("omx-comp", "comp"), "resp 0")
        d.expect("add %s 1" % omx_uri("omx-eq8", "eq8"), "resp 1")
        d.expect("add %s 2" % omx_uri("omx-eq32", "eq32"), "resp 2")
        comp = [("threshold", comp_id["thresholdDb"], "dB", ""), ("ratio", comp_id["ratio"], "ratio", ""),
                ("knee", comp_id["kneeDb"], "dB", ""), ("makeup", comp_id["makeupDb"], "dB", "")]
        for sym, v in (("thresholdDb", -24.5), ("ratio", 4.0), ("kneeDb", 6.0), ("makeupDb", 2.25)):
            d.expect("param_set 0 %s %s" % (comp_id[sym], v), "resp 0")
        d.expect(bind_line(0, 0, "transfer_curve", "dynamics", comp), "resp 0")
        eq8 = []
        for b in range(1, 9):
            eq8 += [("band_type.%d" % (b - 1), eq8_id["b%d_type" % b], "", eq_shapes), ("band_freq.%d" % (b - 1), eq8_id["b%d_freq" % b], "Hz", ""),
                    ("band_gain.%d" % (b - 1), eq8_id["b%d_gain" % b], "dB", ""), ("band_q.%d" % (b - 1), eq8_id["b%d_q" % b], "", ""),
                    ("band_on.%d" % (b - 1), eq8_id["b%d_on" % b], "", "")]
        for b, (ty, g, q) in enumerate([(1, 4.5, 0.75), (0, -6.0, 2.0), (0, 3.0, 1.5), (3, 0.0, 8.0), (0, 1.25, 1.0),
                                        (0, -2.5, 4.0), (0, 0.5, 0.5), (2, -3.0, 0.75)], 1):
            for sym, v in (("b%d_type" % b, ty), ("b%d_gain" % b, g), ("b%d_q" % b, q), ("b%d_on" % b, 1)):
                d.expect("param_set 1 %s %s" % (eq8_id[sym], v), "resp 0")
        d.expect(bind_line(1, 0, "eq_response", "eq", eq8), "resp 0")
        eq32 = []
        for b in range(1, 33):
            eq32 += [("band_type.%d" % (b - 1), eq32_id["b%d_type" % b], "", eq_shapes), ("band_freq.%d" % (b - 1), eq32_id["b%d_freq" % b], "Hz", ""),
                     ("band_gain.%d" % (b - 1), eq32_id["b%d_gain" % b], "dB", ""), ("band_q.%d" % (b - 1), eq32_id["b%d_q" % b], "", ""),
                     ("band_on.%d" % (b - 1), eq32_id["b%d_on" % b], "", "")]
            d.expect("param_set 2 %s %s" % (eq32_id["b%d_gain" % b], ((b * 5) % 25 - 12) / 2), "resp 0")
            d.expect("param_set 2 %s 1" % eq32_id["b%d_on" % b], "resp 0")
        for k in range(3):
            d.expect(bind_line(2, 0, "eq_response", "eq", eq32[k * 54:(k + 1) * 54]), "resp 0")
        cases = [(0, "transfer_curve", "dynamics", 41, comp), (1, "eq_response", "eq", 128, eq8),
                 (2, "eq_response", "eq", 256 - 3 * 32, eq32)]

        def held(why):
            """pre: every case is bound; post: returns when each reply equals the oracle's, Fail naming the first that does not"""
            for inst, kind, family, points, terms in cases:
                want = curve_oracle(kind, family, points, terms, values_of(d, inst, terms))
                got = d.send("curve_points %d 0 %d" % (inst, points))
                check(got == want and got.startswith("resp 0 "),
                      "%s: curve_points %d is omx_curve_points over its values: %.120r vs %.120r" % (why, inst, got, want))
        held("as bound")
        d.expect("param_set 0 %s 2.0" % comp_id["ratio"], "resp 0")
        held("a ratio changed on the instance")
        d.expect("curve_points 2 0 %d" % (256 - 3 * 32 + 1), "resp -539")
        _, w = d.holder(2)
        mark = d.mark()
        os.kill(w["pid"], signal.SIGKILL)
        d.wait_event("instance_restored 2 ", since=mark)
        held("after the kill")
        d.expect("curve_points 0 7 41", "resp -537")
        d.expect("curve_points 0 0 1", "resp -539")
        d.expect("curve_points 9 0 41", "resp -3")
        d.expect("curve_bind 0 1 transfer_curve reverb threshold=%s:dB" % comp_id["thresholdDb"], "resp -536")
        d.expect("curve_bind 0 1 transfer_curve dynamics threshold=%s:Hz" % comp_id["thresholdDb"], "resp -538")
        # a unit is a standard unit id (Hz, dB, ...): the old lower-case code word is no unit, refused the same way
        d.expect("curve_bind 0 1 transfer_curve dynamics threshold=%s:db" % comp_id["thresholdDb"], "resp -538")
        d.expect("curve_bind 0 1 transfer_curve dynamics threshold=nope:dB", "resp -103")
        d.expect("curve_bind 0 1 transfer_curve dynamics threshold", "resp -902")
    finally:
        d.close()


if __name__ == "__main__":
    sys.exit(run_tests(TESTS))
