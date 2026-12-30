#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""Which bundle lilv takes for each LV2 plugin on the search path, and its binary (plugin-qualification#199).

lilv loads one world over the whole LV2_PATH; where two bundles describe one plugin URI, its version rule decides
(the higher lv2:minorVersion, then lv2:microVersion, replaces the other). An LV2 complement writes a replacing bundle
with the microVersion one above, so lilv, and every host built on it, loads that one. The sync keys an LV2 plugin by
the bundle lilv takes, never by the first one a directory listing finds.

    LV2_PATH=<dir>:<dir>... lv2_resolve.py

prints one JSON object: {"plugins": [{"uri", "bundle", "binary"}, ...]}, `bundle` a directory, `binary` the absolute
path of the library lilv would load (it may lie outside the bundle).

    lv2_resolve.py --version <bundle> <uri>

prints the version the plugin states in that bundle, `<minorVersion>.<microVersion>`, and nothing when it does not state
both (plugin-qualification#155). No other bundle is read.
"""
import json
import sys
from urllib.parse import unquote, urlparse


def path_of(uri):
    """A file: URI as a path, its trailing slash dropped."""
    return unquote(urlparse(uri).path).rstrip("/")


def stated_version(world, plugin):
    """`minor.micro` as the plugin states them.

    PRE: a plugin of the world, a TypeError otherwise. POST: None unless both are whole numbers.
    """
    if world is None or plugin is None:
        raise TypeError("stated_version: a world and a plugin of it are given")
    parts = []
    for name in ("minorVersion", "microVersion"):
        values = [str(v) for v in plugin.get_value(world.new_uri("http://lv2plug.in/ns/lv2core#" + name))]
        if len(values) != 1 or not values[0].isdecimal():
            return None
        parts.append(str(int(values[0])))
    return ".".join(parts)


def print_version(lilv, bundle, uri):
    """Prints the version of the plugin of one bundle, nothing when it states none.

    PRE: the bundle's path and the plugin's URI, a TypeError when one is empty.
    POST: none: 0, or 1 when the bundle does not hold the plugin.
    """
    if not bundle or not uri:
        raise TypeError("print_version: a bundle and a URI are given")
    world = lilv.World()
    world.load_bundle(world.new_file_uri(None, bundle.rstrip("/") + "/"))
    found = [p for p in world.get_all_plugins() if str(p.get_uri()) == uri]
    if not found:
        print(f"lv2_resolve: {bundle} holds no {uri}", file=sys.stderr)
        return 1
    version = stated_version(world, found[0])
    if version is not None:
        print(version)
    return 0


def main(argv):
    """The plugins lilv lists, or with --version the version of one.

    PRE: none (other arguments are answered with the usage).
    POST: none: the exit status, 2 for a wrong call or no lilv.
    """
    if argv and (argv[0] != "--version" or len(argv) != 3):
        print("usage: lv2_resolve.py [--version <bundle> <uri>]", file=sys.stderr)
        return 2
    try:
        from lilv_load import load_lilv

        lilv = load_lilv()
    except ImportError as e:
        print(f"lv2_resolve: lilv's Python bindings are not installed: {e}", file=sys.stderr)
        return 2
    if argv:
        return print_version(lilv, argv[1], argv[2])
    world = lilv.World()
    world.load_all()
    out = []
    for plugin in world.get_all_plugins():
        library = plugin.get_library_uri()
        out.append({
            "uri": str(plugin.get_uri()),
            "bundle": path_of(str(plugin.get_bundle_uri())),
            "binary": path_of(str(library)) if library is not None else None,
        })
    out.sort(key=lambda p: p["uri"])
    json.dump({"plugins": out}, sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
