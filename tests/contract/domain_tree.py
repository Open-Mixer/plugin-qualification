# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""What the tests of this tree's contract domains share (test_domain_owned.py, test_machine_owned.py): where a domain's
document is, who it says owns it, its words, the faults of its catalogs, and what `make install-contract` writes."""
import hashlib
import json
import os
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SOURCE = os.path.join(ROOT, "contract.d")
OWNER = "plugin-qualification"
LANGS = ("ca", "de", "es", "fr", "it", "pt")


def document(domain):
    """the document of a domain within a contract directory"""
    return os.path.join(domain, domain + ".json")


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def owners(domain):
    """every owner the document and the catalogs of this tree's domain name"""
    catalogs = os.path.join(SOURCE, domain, "catalogs")
    return sorted({load(os.path.join(SOURCE, document(domain)))["info"].get("x-owner")}
                  | {load(os.path.join(catalogs, f)).get("owner") for f in os.listdir(catalogs)})


def words(doc):
    """the words items and their words; a scalar (QUALIFICATION_LATENCY_LINE_MS, 0.3.0) has none and is held on its own"""
    return {k: [[e["title"], e["const"]] for e in v["oneOf"]] for k, v in doc["components"]["schemas"].items() if "oneOf" in v}


def catalog_findings(contract_dir, domain, wanted):
    """the catalog faults of <contract_dir>/<domain>: a word of the items `wanted` (item -> its words) without an entry in a
    language, an entry naming no word of the document, an entry whose source is not the sha256 of its word's x-text; each
    names the language and the key"""
    doc = load(os.path.join(contract_dir, document(domain)))
    text = {"%s.%s" % (k, e["const"]): e["x-text"] for k, v in doc["components"]["schemas"].items() for e in v.get("oneOf", [])}
    found = []
    for lang in LANGS:
        path = os.path.join(contract_dir, domain, "catalogs", lang + ".json")
        if not os.path.isfile(path):
            found.append("%s: no catalog" % lang)
            continue
        messages = load(path)["messages"]
        for item, ws in wanted.items():
            found += ["%s: no entry %s.%s" % (lang, item, w) for w in ws if "%s.%s" % (item, w) not in messages]
        for key, m in messages.items():
            if key not in text:
                found.append("%s: %s names no word of the document" % (lang, key))
            elif m.get("source") != hashlib.sha256(text[key].encode("utf-8")).hexdigest():
                found.append("%s: %s is not current with its word's x-text" % (lang, key))
    return found


def install(dest):
    """`make install-contract DESTDIR=<dest>`: (the contract directory it wrote, None), or (None, why there is none)"""
    cmd = ["make", "--no-print-directory", "-C", ROOT, "install-contract", "DESTDIR=" + dest]
    if os.environ.get("INSTALL_CONTRACT_DIR"):
        cmd.append("INSTALL_CONTRACT_DIR=" + os.environ["INSTALL_CONTRACT_DIR"])
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        return None, r.stderr.strip() or r.stdout.strip() or "make install-contract: exit %d" % r.returncode
    held = [os.path.dirname(d) for d, _, fs in os.walk(dest) if os.path.basename(d) == OWNER and "MANIFEST.json" in fs]
    return (held[0], None) if len(held) == 1 else (None, "no %s/MANIFEST.json installed" % OWNER)


def installed_domain(installed, domain):
    """the installed contract directory, held to hold `domain`: a missing one is refused by name"""
    tree, why = installed
    assert tree is not None and os.path.isfile(os.path.join(tree, document(domain))), \
        "make install-contract installs no %s domain: %s" % (domain, why or "no %s" % document(domain))
    return tree
