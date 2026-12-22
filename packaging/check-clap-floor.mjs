#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
//
// Check that the RPM spec and the Debian control file declare the same CLAP floor (floors only: neither states a ceiling).
// Nothing ties `packaging/plugin-qualification.spec`'s `clap-devel` constraint to `debian/control`'s
// `clap-headers` one; they drifted (openmixer/plugin-qualification#30) and this catches it again.
//
//   node packaging/check-clap-floor.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "@openmixer/omx-contract/entry";

/**
 * `{ floor }` read from the spec's `clap-devel` build requirement, or null if absent.
 * PRE: `spec` is the spec's text (a string); anything else is refused by a throw.
 * POST: null, or a floor of digits and dots (checked).
 * @param {string} spec
 * @returns {{ floor: string } | null}
 */
export function specClapRange(spec) {
  if (typeof spec !== "string") throw new TypeError("specClapRange: the spec is a text");
  const m = /^BuildRequires:\s*clap-devel\s*>=\s*([\w.]+)/m.exec(spec);
  if (m && !/^[0-9][0-9.]*$/.test(m[1])) throw new Error(`specClapRange: POST: '${m[1]}' is no version floor`);
  return m ? { floor: m[1] } : null;
}

/** `{ floor }` read from `debian/control`'s `clap-headers` constraint, or null if absent. */
export function controlClapRange(control) {
  const m = /clap-headers \(>=\s*([\w.]+)~\)/.exec(control);
  return m ? { floor: m[1] } : null;
}

/**
 * null when the spec and `debian/control` declare the same CLAP floor; the failure message otherwise.
 * PRE: `spec` and `control` are the texts of the two files (strings); anything else is refused by a throw.
 * POST: null exactly when both name a floor and the floors are equal; otherwise a non-empty message naming the file that
 * lacks its constraint or both floors (checked before it is returned).
 * @param {string} spec
 * @param {string} control
 * @returns {string | null}
 */
export function checkClapFloor(spec, control) {
  if (typeof spec !== "string" || typeof control !== "string") throw new TypeError("checkClapFloor: the spec and debian/control are texts");
  const fromSpec = specClapRange(spec);
  const fromControl = controlClapRange(control);
  let failure;
  if (!fromSpec) failure = "packaging/plugin-qualification.spec: no clap-devel constraint found";
  else if (!fromControl) failure = "debian/control: no clap-headers constraint found";
  else if (fromSpec.floor === fromControl.floor) failure = null;
  else
    failure =
      `the CLAP floor differs: packaging/plugin-qualification.spec has >= ${fromSpec.floor}; ` +
      `debian/control has >= ${fromControl.floor}`;
  const agree = fromSpec !== null && fromControl !== null && fromSpec.floor === fromControl.floor;
  if ((failure === null) !== agree || (failure !== null && failure.length === 0)) throw new Error("checkClapFloor: POST: null only when both floors are found and equal");
  return failure;
}

if (isMain(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const spec = readFileSync(join(root, "packaging/plugin-qualification.spec"), "utf8");
  const control = readFileSync(join(root, "debian/control"), "utf8");
  const failure = checkClapFloor(spec, control);
  if (failure) {
    console.error(`check-clap-floor: ${failure}`);
    process.exit(1);
  }
  console.log("check-clap-floor: the spec and debian/control agree on the CLAP floor");
}
