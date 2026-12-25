#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""tests/contract/test_domain_owned.py: plugin-qualification owns the domain `qualification`
(contract.d/qualification/qualification.json and its catalogs), the qualification recut wave 2: the judge owns its words.
The domain was plugin-qualify's up to its 1.4.0, then plugin-hostd's (contract.d/qualification/ there, shipped by
plugin-hostd-contract), and moves here with the engine; plugin-qualification-contract ships it.

a. golden: the document of this checkout, and the tree `make install-contract DESTDIR=<tmp>` installs, hold exactly the
   golden items with the golden words (fixtures/qualification-golden.json, the one golden file the TypeScript reads too);
   info.x-owner and every catalog's owner are plugin-qualification;
b. the engine's words: QUALIFICATION_ENGINE_REFUSALS (qualification.no-server, .busy, .config-refused, .target-refused,
   .cancelled), QUALIFICATION_DEPTHS (quick, full) and QUALIFICATION_SERVERS (jack2-dummy) are items of the installed
   document, and every word of them has a catalog entry in ca, de, es, fr, it and pt whose source is the sha256 of the
   word's x-text; every catalog entry of the domain names a word of it and is current with its x-text;
b2. the behaviour run's words (0.2.0): QUALIFICATION_BEHAVIOUR_GROUPS (modular, midi-only, content, analyser, generator,
   instrument, effect, unclassified) and QUALIFICATION_BEHAVIOUR_STEPS (load, sound, state-save, state-load, state) are
   items of the installed document, and QUALIFICATION_ADAPTER_HOSTS ends with plugin-hostd; each of these items says
   x-since 0.2.0 (a word carries none: omx-contract keeps x-since on a word for verbs alone), and each of their words,
   plugin-hostd included, has a current catalog entry in every language;
c. sabotage, on scratch copies of the installed tree (the source is never edited): one word removed, one item removed,
   and one catalog key removed are each refused, the last by the language and the key;
d. the move is faithful: when QUALIFICATION_OLD_DOMAIN names a contract directory holding plugin-hostd's qualification
   domain, the two documents are equal but for the owner, the version, the engine's and the behaviour run's items and
   the adapter host plugin-hostd, its issue citations read under this repository's n23 name (skipped, and said so, when
   it is not set).

Run: python3 -m pytest tests/contract -q (or this file alone). Environment: INSTALL_CONTRACT_DIR (the installer, as the
Makefile finds it), QUALIFICATION_OLD_DOMAIN (arm d).
"""
import copy
import json
import os
import shutil
import tempfile

import pytest

from domain_tree import LANGS, OWNER, ROOT, SOURCE, catalog_findings, document, installed_domain, load, owners, words

DOMAIN = "qualification"
GOLDEN = os.path.join(ROOT, "fixtures", "qualification-golden.json")
DOC = document(DOMAIN)
ENGINE_ITEMS = {
    "QUALIFICATION_ENGINE_REFUSALS": ["qualification.no-server", "qualification.busy", "qualification.config-refused",
                                      "qualification.target-refused", "qualification.cancelled"],
    "QUALIFICATION_DEPTHS": ["quick", "full"],
    "QUALIFICATION_SERVERS": ["jack2-dummy"],
}
BEHAVIOUR_ITEMS = {
    "QUALIFICATION_BEHAVIOUR_GROUPS": ["modular", "midi-only", "content", "analyser", "generator", "instrument", "effect",
                                       "unclassified"],
    "QUALIFICATION_BEHAVIOUR_STEPS": ["load", "sound", "state-save", "state-load", "state"],
}
BEHAVIOUR_SINCE = "0.2.0"
ADAPTER_HOSTS = "QUALIFICATION_ADAPTER_HOSTS"
# the latency line (0.3.0, owner ruling 2026-12-21): the ONE number plugin-qualify writes and the console tiers by, a scalar
LATENCY_LINE = "QUALIFICATION_LATENCY_LINE_MS"
ADAPTER_HOST_NEW = "plugin-hostd"
NEW_WORDS = {**ENGINE_ITEMS, **BEHAVIOUR_ITEMS, ADAPTER_HOSTS: [ADAPTER_HOST_NEW]}


def test_the_document_is_in_this_tree_and_owned_here():
    path = os.path.join(SOURCE, DOC)
    assert os.path.isfile(path), "contract.d/qualification/qualification.json is not in this tree"
    assert owners(DOMAIN) == [OWNER], "the document's owner and every catalog's is %s: %s" % (OWNER, owners(DOMAIN))
    assert words(load(path)) == load(GOLDEN), "the document's items and words are the golden ones"


def test_the_latency_line_is_one_scalar_in_ms():
    item = load(os.path.join(SOURCE, DOC))["components"]["schemas"][LATENCY_LINE]
    assert (item["x-kind"], item["x-unit"], item["x-since"]) == ("scalar", "ms", "0.3.0"), item
    assert isinstance(item["x-value"], (int, float)) and item["x-value"] > 0, item


def test_install_contract_installs_the_domain_byte_for_byte(installed):
    tree = installed_domain(installed, DOMAIN)
    with open(os.path.join(tree, DOC), "rb") as a, open(os.path.join(SOURCE, DOC), "rb") as b:
        assert a.read() == b.read(), "the installed document is not the source, byte for byte"
    for lang in LANGS:
        assert os.path.isfile(os.path.join(tree, "qualification", "catalogs", lang + ".json")), "no catalog %s installed" % lang
    assert words(load(os.path.join(tree, DOC))) == load(GOLDEN)


def test_the_engines_words_are_items_of_the_installed_domain(installed):
    tree = installed_domain(installed, DOMAIN)
    schemas = load(os.path.join(tree, DOC))["components"]["schemas"]
    for item, ws in ENGINE_ITEMS.items():
        assert item in schemas, "the installed domain has no item %s" % item
        assert [e["const"] for e in schemas[item]["oneOf"]] == ws, item


def test_the_behaviour_runs_words_are_items_of_the_installed_domain_since_0_2_0(installed):
    tree = installed_domain(installed, DOMAIN)
    schemas = load(os.path.join(tree, DOC))["components"]["schemas"]
    for item, ws in BEHAVIOUR_ITEMS.items():
        assert item in schemas, "the installed domain has no item %s" % item
        assert [e["const"] for e in schemas[item]["oneOf"]] == ws, item
        assert schemas[item].get("x-since") == BEHAVIOUR_SINCE, "%s says x-since %s" % (item, schemas[item].get("x-since"))
    hosts = schemas[ADAPTER_HOSTS]["oneOf"]
    assert hosts[-1]["const"] == ADAPTER_HOST_NEW, "%s does not end with %s" % (ADAPTER_HOSTS, ADAPTER_HOST_NEW)


def test_every_engine_word_has_a_current_entry_in_every_catalog(installed):
    tree = installed_domain(installed, DOMAIN)
    assert catalog_findings(tree, DOMAIN, NEW_WORDS) == []


def test_sabotage_a_word_an_item_and_a_catalog_key_removed_are_refused(installed):
    tree = installed_domain(installed, DOMAIN)
    golden = load(GOLDEN)
    with tempfile.TemporaryDirectory(prefix="plugin-qualification-sabotage.") as tmp:
        scratch = os.path.join(tmp, "tree")
        shutil.copytree(tree, scratch)
        bad = load(os.path.join(scratch, DOC))
        item = bad["components"]["schemas"]["QUALIFICATION_MEASUREMENT_VERDICT_RATINGS"]
        item["oneOf"] = [e for e in item["oneOf"] if e["title"] != "conditional"]
        assert words(bad) != golden, "a tree with one word removed passes the golden comparison"
        bad2 = copy.deepcopy(load(os.path.join(scratch, DOC)))
        del bad2["components"]["schemas"]["QUALIFICATION_ENGINE_REFUSALS"]
        assert words(bad2) != golden, "a tree with one item removed passes the golden comparison"
        cat = os.path.join(scratch, "qualification", "catalogs", "de.json")
        c = load(cat)
        del c["messages"]["QUALIFICATION_ENGINE_REFUSALS.qualification.busy"]
        with open(cat, "w", encoding="utf-8") as f:
            json.dump(c, f)
        assert catalog_findings(scratch, DOMAIN, NEW_WORDS) == ["de: no entry QUALIFICATION_ENGINE_REFUSALS.qualification.busy"]


def test_the_move_is_faithful_to_plugin_hostds_domain():
    old = os.environ.get("QUALIFICATION_OLD_DOMAIN")
    if not old or not os.path.isfile(os.path.join(old, DOC)):
        pytest.skip("QUALIFICATION_OLD_DOMAIN names no directory holding plugin-hostd's qualification domain")
    with open(os.path.join(old, DOC), encoding="utf-8") as f:
        # the issues it cites are this repository's, named as the n23 rename names it
        o = json.loads(f.read().replace("(plugin-qualify#", "(plugin-qualification#"))
    d = load(os.path.join(SOURCE, DOC))
    for item in (*ENGINE_ITEMS, *BEHAVIOUR_ITEMS, LATENCY_LINE):
        del d["components"]["schemas"][item]
    d["components"]["schemas"][ADAPTER_HOSTS]["oneOf"] = [
        e for e in d["components"]["schemas"][ADAPTER_HOSTS]["oneOf"] if e["const"] != ADAPTER_HOST_NEW]
    o["info"]["x-owner"], o["info"]["version"] = d["info"]["x-owner"], d["info"]["version"]
    assert o == d, "the document is plugin-hostd's, but for the owner, the version and the new items and words"


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
