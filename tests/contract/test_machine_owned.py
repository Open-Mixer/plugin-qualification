#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""tests/contract/test_machine_owned.py: plugin-qualification owns the domain `machine` (contract.d/machine/machine.json and
its catalogs), the words of the machine a figure was taken on. Every record and the qualification store read them, so they
come with the words of a qualification, in plugin-qualification-contract, and never with the daemon: up to
plugin-hostd-contract 0.26 they were installed by the daemon's package, and a store read on a machine without it was refused.

a. golden: the document of this checkout holds exactly the items below, each word with its number, and marks the three items
   whose numbers are compiled into the probe and the daemon (x-c-codes); its owner and every catalog's is plugin-qualification;
b. `make install-contract` installs it byte for byte with its catalogs, and the package's manifest names both domains;
c. each item says the version of the domain that first carried it (x-since), never one above the document's own; an item the
   domain gains is added to SINCE with that version;
d. every word has an entry in ca, de, es, fr, it and pt that is current with the word's x-text, but for the machine families,
   which no catalog has yet;
e. sabotage, on copies: a changed number, a word removed, an x-since above the document's, one that is missing, an item that
   is not listed and a catalog key removed are each refused;
f. the move is faithful: when MACHINE_OLD_DOMAIN names a contract directory holding plugin-hostd's machine domain, the
   document and the catalogs are equal but for the owner, the version and the one word the domain renames at 0.2.0
   (RENAMED), which keeps its number, its title and its sentences (skipped, and said so, when it is not set).

Run: python3 -m pytest tests/contract -q (or this file alone). Environment: INSTALL_CONTRACT_DIR (the installer, as the
Makefile finds it), MACHINE_OLD_DOMAIN (arm f).
"""
import copy
import json
import os
import re
import shutil

import pytest

from domain_tree import LANGS, OWNER, SOURCE, catalog_findings, document, installed_domain, load, owners

DOMAIN = "machine"
DOC = document(DOMAIN)
# item -> [title, word, number]: the number is what the probe and the daemon write in a record and in the history, so a
# number that changes reads an old record as another machine
GOLDEN = {
    "MACHINE_CLASS_FIELDS": [["arch", "arch", 0], ["family", "family", 1], ["coreBand", "coreBand", 2],
                             ["clockBand", "clockBand", 3], ["preemptRt", "preemptRt", 4],
                             ["cstatesLimited", "cstatesLimited", 5]],
    "MACHINE_PROFILE_FIELDS": [["governor", "governor", 0], ["turbo", "turbo", 1], ["smt", "smt", 2],
                               ["preempt", "preempt", 3], ["cpuidle", "cpuidle", 4]],
    "MACHINE_CORE_BANDS": [["cores1To2", "1-2", 0], ["cores3To4", "3-4", 1], ["cores5To8", "5-8", 2],
                           ["cores9To16", "9-16", 3], ["cores17To32", "17-32", 4], ["cores33Up", "33+", 5]],
    "MACHINE_CLOCK_BANDS": [["under1500MHz", "0-1.5GHz", 0], ["from1500To2500MHz", "1.5-2.5GHz", 1],
                            ["from2500To3500MHz", "2.5-3.5GHz", 2], ["from3500To4500MHz", "3.5-4.5GHz", 3],
                            ["from4500MHz", "4.5GHz+", 4]],
    "MACHINE_ARCHES": [["x8664", "x86_64", 0], ["aarch64", "aarch64", 1]],
    "MACHINE_FAMILIES": [["intel", "intel", 0], ["amd", "amd", 1], ["arm", "arm", 2], ["unknown", "unknown", 3]],
}
C_CODES = ["MACHINE_CLOCK_BANDS", "MACHINE_CORE_BANDS", "MACHINE_FAMILIES"]
SINCE = {item: "0.1.0" for item in GOLDEN}
# (item, the word below 0.2.0, the word from then on): `<` is no character of a contract's word
RENAMED = ("MACHINE_CLOCK_BANDS", "<1.5GHz", "0-1.5GHz")
UNTRANSLATED = "MACHINE_FAMILIES"
SEMVER = re.compile(r"^([0-9]+)\.([0-9]+)\.([0-9]+)$")


def coded(doc):
    """item -> its words with their numbers, as GOLDEN writes them"""
    return {k: [[e["title"], e["const"], e.get("x-code")] for e in v["oneOf"]] for k, v in doc["components"]["schemas"].items()}


def since_findings(doc):
    """the items of the document whose x-since is missing, above the document's own version, or not the one SINCE lists"""
    def number(v):
        return tuple(int(x) for x in SEMVER.match(v).groups())

    own, items, found = doc["info"]["version"], doc["components"]["schemas"], []
    for item, schema in items.items():
        since = schema.get("x-since")
        if since is None or not SEMVER.match(since):
            found.append("%s has no x-since version (%r)" % (item, since))
        elif number(since) > number(own):
            found.append("%s x-since %s is above the document's %s" % (item, since, own))
        elif item not in SINCE:
            found.append("%s is not listed in SINCE (add the version that adds it)" % item)
        elif since != SINCE[item]:
            found.append("%s x-since is %s, the domain added it at %s" % (item, since, SINCE[item]))
    return found + ["%s is listed in SINCE and not in the document" % item for item in SINCE if item not in items]


def translation_findings(contract_dir):
    """the catalog faults of the domain, but for the words of UNTRANSLATED that have no entry"""
    wanted = {item: [w for _, w, _ in words] for item, words in GOLDEN.items()}
    return [f for f in catalog_findings(contract_dir, DOMAIN, wanted) if ": no entry %s." % UNTRANSLATED not in f]


def source():
    path = os.path.join(SOURCE, DOC)
    assert os.path.isfile(path), "contract.d/machine/machine.json is not in this tree"
    return load(path)


def test_the_document_is_in_this_tree_and_owned_here():
    doc = source()
    assert owners(DOMAIN) == [OWNER], "the document's owner and every catalog's is %s: %s" % (OWNER, owners(DOMAIN))
    assert coded(doc) == GOLDEN, "the document's items, words and numbers are the golden ones"
    marked = sorted(k for k, v in doc["components"]["schemas"].items() if v.get("x-c-codes"))
    assert marked == C_CODES, "the items whose numbers C code reads: %s" % marked


def test_install_contract_installs_the_domain_byte_for_byte(installed):
    tree = installed_domain(installed, DOMAIN)
    for rel in (DOC, *(os.path.join(DOMAIN, "catalogs", lang + ".json") for lang in LANGS)):
        assert os.path.isfile(os.path.join(tree, rel)), "%s is not installed" % rel
        with open(os.path.join(tree, rel), "rb") as a, open(os.path.join(SOURCE, rel), "rb") as b:
            assert a.read() == b.read(), "the installed %s is not the source, byte for byte" % rel


def test_the_packages_manifest_names_both_domains(installed):
    tree = installed_domain(installed, DOMAIN)
    assert sorted(load(os.path.join(tree, OWNER, "MANIFEST.json"))["domains"]) == ["machine", "qualification"]


def test_every_item_says_the_version_of_the_domain_that_added_it():
    assert since_findings(source()) == []


def test_every_word_but_the_families_has_a_current_entry_in_every_catalog(installed):
    assert translation_findings(installed_domain(installed, DOMAIN)) == []


SINCE_PLANTS = {
    "MACHINE_ARCHES x-since 2.18.0 is above the document's 0.2.0":
        lambda items: items["MACHINE_ARCHES"].__setitem__("x-since", "2.18.0"),
    "MACHINE_FAMILIES x-since is 0.0.9, the domain added it at 0.1.0":
        lambda items: items["MACHINE_FAMILIES"].__setitem__("x-since", "0.0.9"),
    "MACHINE_CORE_BANDS has no x-since version (None)":
        lambda items: items["MACHINE_CORE_BANDS"].pop("x-since"),
    "MACHINE_PLANTED is not listed in SINCE (add the version that adds it)":
        lambda items: items.__setitem__("MACHINE_PLANTED", copy.deepcopy(items["MACHINE_ARCHES"])),
    "MACHINE_ARCHES is listed in SINCE and not in the document":
        lambda items: items.pop("MACHINE_ARCHES"),
}


@pytest.mark.parametrize("finding", SINCE_PLANTS)
def test_sabotage_a_wrong_since_is_refused(finding):
    doc = source()
    SINCE_PLANTS[finding](doc["components"]["schemas"])
    assert since_findings(doc) == [finding]


def test_sabotage_a_changed_number_and_a_removed_word_are_refused():
    doc = source()
    doc["components"]["schemas"]["MACHINE_CLOCK_BANDS"]["oneOf"][0]["x-code"] = 7
    assert coded(doc) != GOLDEN, "a domain with a changed number passes the golden comparison"
    doc = source()
    del doc["components"]["schemas"]["MACHINE_ARCHES"]["oneOf"][1]
    assert coded(doc) != GOLDEN, "a domain with a word removed passes the golden comparison"


def test_sabotage_a_catalog_key_removed_is_refused(installed, tmp_path):
    scratch = tmp_path / "tree"
    shutil.copytree(installed_domain(installed, DOMAIN), scratch)
    path = scratch / DOMAIN / "catalogs" / "de.json"
    catalog = load(path)
    del catalog["messages"]["MACHINE_CORE_BANDS.33+"]
    path.write_text(json.dumps(catalog), encoding="utf-8")
    assert translation_findings(scratch) == ["de: no entry MACHINE_CORE_BANDS.33+"]


def test_the_move_is_faithful_to_plugin_hostds_domain():
    old = os.environ.get("MACHINE_OLD_DOMAIN")
    if not old or not os.path.isfile(os.path.join(old, DOC)):
        pytest.skip("MACHINE_OLD_DOMAIN names no directory holding plugin-hostd's machine domain")
    item, before, after = RENAMED
    was, now = load(os.path.join(old, DOC)), source()
    assert was["info"].pop("x-owner") == "plugin-hostd", "MACHINE_OLD_DOMAIN's domain is plugin-hostd's"
    del now["info"]["x-owner"]
    assert (was["info"].pop("version"), now["info"].pop("version")) == ("0.1.0", "0.2.0"), "the versions of the two"
    renamed = [e for e in was["components"]["schemas"][item]["oneOf"] if e["const"] == before]
    assert len(renamed) == 1, "plugin-hostd's domain holds the word %s once" % before
    renamed[0]["const"] = after
    assert was == now, "the document is plugin-hostd's, but for the owner, the version and the word %s" % after
    for lang in LANGS:
        was, now = (load(os.path.join(d, DOMAIN, "catalogs", lang + ".json")) for d in (old, SOURCE))
        del was["owner"], now["owner"]
        was["messages"]["%s.%s" % (item, after)] = was["messages"].pop("%s.%s" % (item, before))
        assert was == now, "the catalog %s is plugin-hostd's, but for the owner and the key of %s" % (lang, after)


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
