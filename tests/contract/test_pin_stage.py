#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""tests/contract/test_pin_stage.py: the scratch contract directory of test_pin_from.py holds what its documents require, as
far down as it goes (plugin-db's `format` requires omx-contract's `term`), and never the domain pin nor plugin-hostd-protocol,
which the arms stage or leave out. A fake installed directory holds a chain, a cycle, a requirement nobody installed and a
domain nobody requires."""
import json
import os
import shutil

import test_pin_from as pin_from

REQUIRES = {"format": ["term"], "term": ["base", "missing", "pin"], "base": ["term"], "pin": [], "plugin-hostd-protocol": [],
            "asked": [], "unrelated": []}


def test_what_a_staged_domain_requires_is_staged(tmp_path):
    installed, d = tmp_path / "installed", tmp_path / "staged"
    for domain, names in REQUIRES.items():
        os.makedirs(installed / domain)
        (installed / domain / (domain + ".json")).write_text(json.dumps({"info": {"x-requires": names}}))
    os.makedirs(d)
    shutil.copytree(installed / "format", d / "format")  # staged by the caller, before the call
    pin_from.stage_required(str(installed), str(d), ["asked", "pin", "plugin-hostd-protocol"])
    assert sorted(os.listdir(d)) == ["asked", "base", "format", "term"]
