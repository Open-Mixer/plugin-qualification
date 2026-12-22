#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * tools/link-installed.mjs: node_modules/@openmixer/plugin-hostd-protocol made a link to the INSTALLED
 * nodejs-plugin-hostd-protocol tree, never a registry copy (the package is on no registry; our npm libraries are the
 * installed packages). The codec of a plugin's identity, its key urn:clap:<id> and its address clap:<path>#<id>, is that
 * package's (its domain identity), and src/hosting-suitability.ts re-exports it; nothing here restates it.
 *
 * The tree: PLUGIN_HOSTD_PROTOCOL_NODE, else <PREFIX>/lib/node_modules/@openmixer/plugin-hostd-protocol (PREFIX /usr).
 * PRE: run from the repository root. POST: the link points at a tree whose package.json is version 0.23.0 or later and
 * whose codec exports clapAddress; else exit 1 naming what is missing (nodejs-plugin-hostd-protocol not installed, or
 * older than the grammar), never a silent build against no codec.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

const FLOOR = [0, 23, 0];
const tree = process.env.PLUGIN_HOSTD_PROTOCOL_NODE || join(process.env.PREFIX || "/usr", "lib", "node_modules", "@openmixer", "plugin-hostd-protocol");
/**
 * Says why the installed codec cannot be linked and ends the run.
 * PRE: none (`why` is the sentence to print).
 * POST: none: the message is on stderr and the process exits 1.
 */
const fail = (why) => {
  console.error(`link-installed: ${why}: install nodejs-plugin-hostd-protocol >= ${FLOOR.join(".")} (or set PLUGIN_HOSTD_PROTOCOL_NODE)`);
  process.exit(1);
};
if (!existsSync(join(tree, "package.json"))) fail(`no @openmixer/plugin-hostd-protocol at ${tree}`);
const version = JSON.parse(readFileSync(join(tree, "package.json"), "utf8")).version ?? "";
const parts = version.split(".").map((n) => parseInt(n, 10));
/**
 * The order of two versions as [major, minor, patch].
 * PRE: `a` and `b` are arrays of three numbers.
 * POST: negative when `a` is older, 0 when equal, positive when newer.
 */
const order = (a, b) => {
  if (a.length !== 3 || b.length !== 3) throw new RangeError("order: a version is [major, minor, patch]");
  const d = a.map((n, i) => n - b[i]).find((x) => x !== 0) ?? 0;
  if (Number.isNaN(d)) throw new RangeError("order: a version part is no number");
  return d;
};
const older = parts.length < 3 || parts.slice(0, 3).some(Number.isNaN) || order(parts.slice(0, 3), FLOOR) < 0;
if (older) fail(`@openmixer/plugin-hostd-protocol ${version} at ${tree} is older than the identity grammar`);
const link = join("node_modules", "@openmixer", "plugin-hostd-protocol");
mkdirSync(join("node_modules", "@openmixer"), { recursive: true });
try {
  lstatSync(link);
  rmSync(link, { recursive: true, force: true });
} catch {
  // no link yet
}
symlinkSync(tree, link);
const codec = await import(join(process.cwd(), link, "clients/typescript/codec/dist/identity.js"));
if (typeof codec.clapAddress !== "function") fail(`@openmixer/plugin-hostd-protocol ${version} at ${tree} has no clapAddress`);
console.log(`link-installed: @openmixer/plugin-hostd-protocol -> ${tree} (${version})`);
