# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""The contract directory this tree installs, written once for every test of tests/contract that reads it."""
import tempfile

import pytest

import domain_tree


@pytest.fixture(scope="session")
def installed():
    with tempfile.TemporaryDirectory(prefix="plugin-qualification-contract.") as tmp:
        yield domain_tree.install(tmp)
