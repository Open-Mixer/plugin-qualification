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
import hashlib
import json
import os
import shutil
import subprocess
import tempfile

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
GOLDEN = os.path.join(ROOT, "fixtures", "qualification-golden.json")
DOC = os.path.join("qualification", "qualification.json")
OWNER = "plugin-qualification"
LANGS = ("ca", "de", "es", "fr", "it", "pt")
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
ADAPTER_HOST_NEW = "plugin-hostd"
NEW_WORDS = {**ENGINE_ITEMS, **BEHAVIOUR_ITEMS, ADAPTER_HOSTS: [ADAPTER_HOST_NEW]}


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def words(doc):
    return {k: [[e["title"], e["const"]] for e in v["oneOf"]] for k, v in doc["components"]["schemas"].items()}


def catalog_findings(domain_dir):
    """the catalog faults of <domain_dir>/qualification: a word of the engine's items without an entry in a language, an
    entry naming no word of the document, an entry whose source is not the sha256 of its word's x-text; each names the
    language and the key"""
    doc = load(os.path.join(domain_dir, DOC))
    text = {"%s.%s" % (k, e["const"]): e["x-text"] for k, v in doc["components"]["schemas"].items() for e in v["oneOf"]}
    found = []
    for lang in LANGS:
        path = os.path.join(domain_dir, "qualification", "catalogs", lang + ".json")
        if not os.path.isfile(path):
            found.append("%s: no catalog" % lang)
            continue
        messages = load(path)["messages"]
        for item, ws in NEW_WORDS.items():
            found += ["%s: no entry %s.%s" % (lang, item, w) for w in ws if "%s.%s" % (item, w) not in messages]
        for key, m in messages.items():
            if key not in text:
                found.append("%s: %s names no word of the document" % (lang, key))
            elif m.get("source") != hashlib.sha256(text[key].encode("utf-8")).hexdigest():
                found.append("%s: %s is not current with its word's x-text" % (lang, key))
    return found


@pytest.fixture(scope="module")
def installed():
    """the contract directory `make install-contract DESTDIR=<tmp>` writes: (its path, the make failure or None)"""
    tmp = tempfile.mkdtemp(prefix="plugin-qualification-contract.")
    cmd = ["make", "--no-print-directory", "-C", ROOT, "install-contract", "DESTDIR=" + tmp]
    if os.environ.get("INSTALL_CONTRACT_DIR"):
        cmd.append("INSTALL_CONTRACT_DIR=" + os.environ["INSTALL_CONTRACT_DIR"])
    r = subprocess.run(cmd, capture_output=True, text=True)
    tree = None
    if r.returncode == 0:
        docs = [d for d, _, fs in os.walk(tmp) if os.path.basename(d) == "qualification" and "qualification.json" in fs]
        tree = os.path.dirname(docs[0]) if len(docs) == 1 else None
    yield tree, (None if tree else (r.stderr.strip() or r.stdout.strip() or "no qualification/qualification.json installed"))
    shutil.rmtree(tmp, ignore_errors=True)


def test_the_document_is_in_this_tree_and_owned_here():
    path = os.path.join(ROOT, "contract.d", DOC)
    assert os.path.isfile(path), "contract.d/qualification/qualification.json is not in this tree"
    doc = load(path)
    assert doc["info"].get("x-owner") == OWNER
    owners = sorted({load(os.path.join(ROOT, "contract.d", "qualification", "catalogs", f)).get("owner")
                     for f in os.listdir(os.path.join(ROOT, "contract.d", "qualification", "catalogs"))})
    assert owners == [OWNER], "every catalog's owner is %s: %s" % (OWNER, owners)
    assert words(doc) == load(GOLDEN), "the document's items and words are the golden ones"


def test_install_contract_installs_the_domain_byte_for_byte(installed):
    tree, why = installed
    assert tree is not None, "make install-contract installs no qualification domain: %s" % why
    with open(os.path.join(tree, DOC), "rb") as a, open(os.path.join(ROOT, "contract.d", DOC), "rb") as b:
        assert a.read() == b.read(), "the installed document is not the source, byte for byte"
    for lang in LANGS:
        assert os.path.isfile(os.path.join(tree, "qualification", "catalogs", lang + ".json")), "no catalog %s installed" % lang
    assert words(load(os.path.join(tree, DOC))) == load(GOLDEN)


def test_the_engines_words_are_items_of_the_installed_domain(installed):
    tree, why = installed
    assert tree is not None, "make install-contract installs no qualification domain: %s" % why
    schemas = load(os.path.join(tree, DOC))["components"]["schemas"]
    for item, ws in ENGINE_ITEMS.items():
        assert item in schemas, "the installed domain has no item %s" % item
        assert [e["const"] for e in schemas[item]["oneOf"]] == ws, item


def test_the_behaviour_runs_words_are_items_of_the_installed_domain_since_0_2_0(installed):
    tree, why = installed
    assert tree is not None, "make install-contract installs no qualification domain: %s" % why
    schemas = load(os.path.join(tree, DOC))["components"]["schemas"]
    for item, ws in BEHAVIOUR_ITEMS.items():
        assert item in schemas, "the installed domain has no item %s" % item
        assert [e["const"] for e in schemas[item]["oneOf"]] == ws, item
        assert schemas[item].get("x-since") == BEHAVIOUR_SINCE, "%s says x-since %s" % (item, schemas[item].get("x-since"))
    hosts = schemas[ADAPTER_HOSTS]["oneOf"]
    assert hosts[-1]["const"] == ADAPTER_HOST_NEW, "%s does not end with %s" % (ADAPTER_HOSTS, ADAPTER_HOST_NEW)


def test_every_engine_word_has_a_current_entry_in_every_catalog(installed):
    tree, why = installed
    assert tree is not None, "make install-contract installs no qualification domain: %s" % why
    assert catalog_findings(tree) == []


def test_sabotage_a_word_an_item_and_a_catalog_key_removed_are_refused(installed):
    tree, why = installed
    assert tree is not None, "make install-contract installs no qualification domain: %s" % why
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
        assert catalog_findings(scratch) == ["de: no entry QUALIFICATION_ENGINE_REFUSALS.qualification.busy"]


def test_the_move_is_faithful_to_plugin_hostds_domain():
    old = os.environ.get("QUALIFICATION_OLD_DOMAIN")
    if not old or not os.path.isfile(os.path.join(old, DOC)):
        pytest.skip("QUALIFICATION_OLD_DOMAIN names no directory holding plugin-hostd's qualification domain")
    with open(os.path.join(old, DOC), encoding="utf-8") as f:
        # the issues it cites are this repository's, named as the n23 rename names it
        o = json.loads(f.read().replace("(plugin-qualify#", "(plugin-qualification#"))
    d = load(os.path.join(ROOT, "contract.d", DOC))
    for item in (*ENGINE_ITEMS, *BEHAVIOUR_ITEMS):
        del d["components"]["schemas"][item]
    d["components"]["schemas"][ADAPTER_HOSTS]["oneOf"] = [
        e for e in d["components"]["schemas"][ADAPTER_HOSTS]["oneOf"] if e["const"] != ADAPTER_HOST_NEW]
    o["info"]["x-owner"], o["info"]["version"] = d["info"]["x-owner"], d["info"]["version"]
    assert o == d, "the document is plugin-hostd's, but for the owner, the version and the new items and words"


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
