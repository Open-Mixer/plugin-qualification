#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The package-time watch lists, written at build from the declared search paths (CSD-02, W6): the system folders of
 * plugin-hostd-protocol's domain search-paths (SEARCH_PATHS_LV2 then SEARCH_PATHS_CLAP, the absolute ones, each once, in
 * the declared order). The rpm's file triggers, the deb's dpkg triggers and plugin-qualify-sync.path's PathChanged lines
 * are this list; none is written by hand. The domain is the first OMX_CONTRACT_PATH directory that holds it, else the
 * installed contract directory (plugin-hostd-protocol-contract, a build dependency); one that is not there stops the
 * build by name.
 *
 *   watch-lists.mjs --folders                 the folders, space separated (the spec's %transfiletrigger lines)
 *   watch-lists.mjs --debian-triggers         debian/<package>.triggers: interest-noawait <folder>, one a line
 *   watch-lists.mjs --path-unit <template>    the template with one PathChanged=<folder> a folder before its Unit= line
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REL = join("search-paths", "search-paths.json");
const INSTALLED = "/usr/share/omx-contract/contract.d";

/**
 * The declared system folders.
 * PRE: env is an environment object; installed is the contract directory read when env names none that holds the domain.
 * POST: a non-empty list of distinct absolute folders, or an Error naming the domain's file.
 */
export function watchedFolders(env = process.env, installed = INSTALLED) {
  if (env === null || typeof env !== "object" || typeof installed !== "string") throw new TypeError("watch-lists: env is an environment object and installed a directory");
  const dirs = (env.OMX_CONTRACT_PATH ?? "").split(":").filter((d) => d !== "");
  const place = join([...dirs, installed].find((d) => existsSync(join(d, REL))) ?? installed, REL);
  let schemas;
  try {
    schemas = JSON.parse(readFileSync(place, "utf8")).components.schemas;
  } catch (e) {
    throw new Error(`watch-lists: the domain search-paths at ${place} is not readable (${e.message}): install plugin-hostd-protocol-contract`);
  }
  const lists = [schemas?.SEARCH_PATHS_LV2?.["x-value"]?.lv2, schemas?.SEARCH_PATHS_CLAP?.["x-value"]?.clap];
  if (!lists.every((l) => Array.isArray(l) && l.every((f) => typeof f === "string"))) throw new Error(`watch-lists: ${place} has no lv2 and clap lists`);
  const folders = [...new Set(lists.flat().filter((f) => f.startsWith("/")))];
  if (folders.length === 0 || folders.some((f) => /\s/.test(f))) throw new Error(`watch-lists: ${place} declares no system folder a trigger can name`);
  return folders;
}

/**
 * One output of the three.
 * PRE: argv is the command line without the program name.
 * POST: the text, ending in a newline; an Error on a usage it does not know.
 */
export function render(argv, env = process.env) {
  if (!Array.isArray(argv)) throw new TypeError("watch-lists: argv is a list");
  const folders = watchedFolders(env);
  let out;
  if (argv.length === 1 && argv[0] === "--folders") out = `${folders.join(" ")}\n`;
  else if (argv.length === 1 && argv[0] === "--debian-triggers") {
    out = `# a plugin package unpacked or removed in any of these folders: postinst triggered scans once for the transaction\n${folders.map((f) => `interest-noawait ${f}\n`).join("")}`;
  } else if (argv.length === 2 && argv[0] === "--path-unit") {
    const template = readFileSync(argv[1], "utf8");
    if (/^PathChanged=/m.test(template) || !/^Unit=/m.test(template)) throw new Error(`watch-lists: ${argv[1]} must name no folder and hold a Unit= line`);
    out = template.replace(/^Unit=/m, `${folders.map((f) => `PathChanged=${f}\n`).join("")}Unit=`);
  } else throw new Error("usage: watch-lists.mjs --folders | --debian-triggers | --path-unit <template>");
  if (!out.endsWith("\n") || !folders.every((f) => out.includes(f))) throw new Error("watch-lists: POST: every folder written");
  return out;
}

/**
 * Whether this file was run, not imported: omx-contract's isMain rule, real paths on both sides, written here because
 * the spec runs this one file while it is parsed, before any npm package is there to import.
 * PRE: script is the path node was started with, or undefined (node -e, a REPL).
 * POST: true exactly when that path, symlinks resolved, is this file.
 */
function runDirectly(script = process.argv[1]) {
  if (script !== undefined && typeof script !== "string") throw new TypeError("watch-lists: PRE: script is a path");
  const here = realpathSync(fileURLToPath(import.meta.url));
  const run = script !== undefined && existsSync(script) && realpathSync(script) === here;
  if (typeof run !== "boolean") throw new Error("watch-lists: POST: a boolean");
  return run;
}

if (runDirectly()) {
  try {
    process.stdout.write(render(process.argv.slice(2)));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
