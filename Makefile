# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
# plugin-qualify builds and tests with pnpm (package.json); this file holds the target Open-Mixer/.github's
# docs-publish.yml calls and the link to the channel's omx-contract the tests and the bundled copy read.

# The published reference: docs-publish.yml runs this with DOCS_OUT, an empty absolute directory, then renders the
# Markdown and the man pages and, at a release tag, publishes the tree under
# https://www.openmixer.org/reference/plugin-qualify/<version>/. Only what the tree keeps: the man pages of the three
# commands (packaging/*.1, the ones the package installs), docs/, README, BUILDING and LICENSE.
.PHONY: docs-site
docs-site:
	@case "$(DOCS_OUT)" in /*) ;; *) echo "docs-site: FAIL - DOCS_OUT '$(DOCS_OUT)' is not an absolute directory: name the directory the reference is written to" >&2; exit 1;; esac
	@for b in bin/*.mjs; do m=packaging/$$(basename "$$b" .mjs).1; test -f "$$m" || { echo "docs-site: FAIL - the command $$b has no man page $$m" >&2; exit 1; }; done
	mkdir -p $(DOCS_OUT)/man $(DOCS_OUT)/docs
	cp README.md BUILDING.md LICENSE $(DOCS_OUT)/
	cp docs/*.md $(DOCS_OUT)/docs/
	cp packaging/*.1 $(DOCS_OUT)/man/

PREFIX ?= /usr/local
OMX_CONTRACT_LIB ?= $(PREFIX)/lib/omx-contract

# The tree reads the omx-contract the channel installs, never the registry's copy pnpm install fetched:
# node_modules/@openmixer/omx-contract becomes a link to omx-contract's directory. A devel wave stages versions the
# registry has not got (npm publishes from a tag only), so the tests and the copy packaging/build.sh bundles are the
# wave's. Link after tsc: the packaged omx-contract ships no declaration files, so the compile reads the registry copy's.
# A package build passes PREFIX=/usr; an omx-contract not installed is refused by name.
.PHONY: link-packaged
link-packaged:
	@test -f $(OMX_CONTRACT_LIB)/package.json || { echo "link-packaged: no omx-contract at $(OMX_CONTRACT_LIB): install its package (or pass PREFIX)" >&2; exit 1; }
	@install -d node_modules/@openmixer
	@rm -rf node_modules/@openmixer/omx-contract
	@ln -sfn $(OMX_CONTRACT_LIB) node_modules/@openmixer/omx-contract
	@echo "link-packaged: @openmixer/omx-contract -> $(OMX_CONTRACT_LIB) ($$(node -p "require('$(OMX_CONTRACT_LIB)/package.json').version"))"

# The contract ratchet (omx-contract's omx-contract-ratchet, installed with omx-contract; never a copy here): every function
# a change touches, internal ones too, states PRE: and POST: (or doxygen's @pre and @post) in its doc comment and checks
# both, and a C struct that keeps state between calls says its invariant and checks it. Judged against the merge base with
# origin/devel (CONTRACT_BASE=<ref> names another), so only touched code is held to it. CI runs it on every pull request.
OMX_CONTRACT_RATCHET ?= omx-contract-ratchet
# typescript comes from this repository's own lockfile; the ratchet's self-test judges scratch repositories in a temporary
# directory, which only NODE_PATH lets resolve it (a self-test that cannot load typescript is NOT MEASURED, exit 2)
export NODE_PATH := $(CURDIR)/node_modules$(if $(NODE_PATH),:$(NODE_PATH))
.PHONY: contract-ratchet
contract-ratchet:
	$(OMX_CONTRACT_RATCHET) --self-test
	$(OMX_CONTRACT_RATCHET) .

# The contract directory is omx-contract-domain's own (its .pc's contractdir), derived, never configured here; the version
# is package.json's, the one declared version.
PKG_CONFIG ?= pkg-config
DATADIR ?= $(PREFIX)/share
CONTRACTDIR ?= $(or $(shell $(PKG_CONFIG) --variable=contractdir omx-contract-domain 2>/dev/null),$(DATADIR)/omx-contract/contract.d)
PQ_VERSION := $(shell sed -n 's/^  "version": "\(.*\)",$$/\1/p' package.json)

# plugin-qualification-contract: the domain qualification (contract.d/qualification: what a qualification measures and
# records, and the words the engine refuses with, with its catalogs) and the domain machine (contract.d/machine: the words
# of the machine a figure was taken on, with its catalogs), which every record and the qualification store read: the
# judge's own words, installed with no daemon. Each is installed to <contractdir>/<domain>/ by the domain mode of
# omx-contract's installer and by nothing else, no copy of ours, and <contractdir>/plugin-qualification/MANIFEST.json
# names both (the owner form: this package's contract there is domains alone). The installer is omx-contract's own when
# installed, a checkout's (OMX_CONTRACT_DIR) otherwise; tests/contract/ holds each domain to its golden words and catalogs.
#
#   make install-contract DESTDIR=...
#   make check-contract     tests/contract/ (pytest)
CONTRACT_OWNER = plugin-qualification
CONTRACT_DOMAINS = qualification machine
INSTALL_CONTRACT_DIR ?= $(firstword $(wildcard $(shell $(PKG_CONFIG) --variable=datadir omx-contract 2>/dev/null)/install-contract-dir.sh) $(wildcard $(OMX_CONTRACT_DIR)/tools/install-contract-dir.sh))
.PHONY: install-contract check-contract
install-contract:
	@test -n "$(INSTALL_CONTRACT_DIR)" || { echo "install-contract: no install-contract-dir.sh: install omx-contract-devel, or set INSTALL_CONTRACT_DIR or OMX_CONTRACT_DIR" >&2; exit 1; }
	@test -n "$(PQ_VERSION)" || { echo "install-contract: no version in package.json" >&2; exit 1; }
	for d in $(CONTRACT_DOMAINS); do sh $(INSTALL_CONTRACT_DIR) --domain contract.d/$$d $(DESTDIR)$(CONTRACTDIR) $(CONTRACT_OWNER) || exit 1; done
	sh $(INSTALL_CONTRACT_DIR) --owner $(CONTRACT_OWNER) $(PQ_VERSION) $(DESTDIR)$(CONTRACTDIR) $(CONTRACT_DOMAINS)

check-contract:
	python3 -m pytest tests/contract -q

# THE PLUGINS IN THE HOST, END TO END (owner ruling 2026-12-17, a test lives in the repository of what it checks;
# Open-Mixer/plugin-qualification#309): the real omx-comp, omx-eq8 and omx-eq32 behind the INSTALLED plugin-hostd over
# jack, in a PipeWire of its own inside a private user, net and pid namespace (tests/hostd-curves/jack.sh): curve_bind and
# curve_points answer omx-dsp's omx_curve_points over the param_get values bit for bit, a 32-band binding sent in three
# lines answers as one, the binding survives a SIGKILL of its worker, each refusal by its code. Everything it runs is a
# package of the channel (ci.yml's hostd-curves job installs them through .github/actions/install-hostd-curves), never a
# sibling checkout; the oracle (curve_reply.c) is built against the installed omx-dsp and plugin-hostd-protocol headers.
# A missing package or plugin fails it by name, and so does a run whose named test never printed its ok line. Not part
# of pnpm test: the package build has no daemon to run against.
HOSTD_CURVES := tests/hostd-curves
HOSTD_CURVES_OK := ok   omx_eq_and_omx_comp_curves_are_omx_curve_points_over_their_values_and_survive_a_kill
$(HOSTD_CURVES)/curve_reply: $(HOSTD_CURVES)/curve_reply.c
	$(CC) -std=gnu99 -Wall -Wextra -Werror -O2 $$(pkg-config --cflags omx-dsp plugin-hostd-protocol) -o $@ $< -lm
.PHONY: test-hostd-curves
test-hostd-curves: $(HOSTD_CURVES)/curve_reply
	@rc=0; CURVE_REPLY=$(abspath $(HOSTD_CURVES)/curve_reply) $(HOSTD_CURVES)/jack.sh curve_e2e.py >$(HOSTD_CURVES)/curve_e2e.log 2>&1 || rc=$$?; \
	cat $(HOSTD_CURVES)/curve_e2e.log; \
	[ "$$rc" = 0 ] || { echo "test-hostd-curves: FAIL (rc $$rc)"; exit 1; }; \
	grep -qxF '$(HOSTD_CURVES_OK)' $(HOSTD_CURVES)/curve_e2e.log || { echo "test-hostd-curves: FAIL the curve test never printed its ok line"; exit 1; }; \
	echo "test-hostd-curves: PASS"
