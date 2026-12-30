// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The stand-ins of a one-plugin sync run, shared by the tests that run `plugin-qualify-sync --plugin` and the sweep
 * around it: two `.clap` files (A and B) on a search path, a scanner, a probe runner and plugin-hostd written as shell
 * scripts in a scratch directory.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { fileSha256, parseSyncArgs, resolveSyncSettings } from "./qualify-sync.js";
import { searchPathClause, searchPathOf, splitPathFlags } from "./hostd-search-path.support.js";
import { statePins } from "./sync-pins.support.js";
import { DESCRIBE_STAND_IN } from "./describe-stand-in.support.js";
import { ensure } from "./contract-check.js";
import { CLAP_PREFIX } from "./hosting-suitability.js";

export const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The scratch directory of the stands; the test removes it after all. */
export const scratch = mkdtempSync(join(tmpdir(), "one-plugin-stands-"));

const PROBE = readFileSync(join(PKG, "fixtures", "probe-output", "success-msi.json"), "utf8");
export const A = "org.example.alpha";
export const B = "org.example.beta";

/**
 * The plugin entry a scanner stand-in lists.
 * PRE: `id` is a non-empty string. POST: an entry carrying that id.
 */
function plugin(id: string) {
  if (typeof id !== "string" || id === "") throw new TypeError("plugin: an id");
  const entry = {
  id, name: id, vendor: "v", version: "1", description: "d", url: "u", features: ["audio-effect"],
  params: [], audio_ports: { inputs: [], outputs: [] }, note_ports: { inputs: 0, outputs: 0 }, latency: 0,
  };
  ensure(entry.id === id, "plugin: the entry carries its id");
  return entry;
}

/**
 * PRE: none; the scratch directory exists.
 * POST: a fresh root holding two .clap files (A and B), the stand-in scanner, probe runner and plugin-hostd, and the settings, state and logs of one run.
 */
export function stands() {
  const root = mkdtempSync(join(scratch, "p-"));
  const clap = join(root, "clap");
  const out = join(root, "out");
  mkdirSync(clap);
  mkdirSync(join(root, "lv2"));
  const fileOf = (id: string): string => join(clap, `${id}.clap`);
  for (const id of [A, B]) writeFileSync(fileOf(id), `the bytes of ${id}`);
  // the scanner lists the one file it is given, as clap-qualify --json <file> does
  for (const id of [A, B]) writeFileSync(join(root, `${id}.clap.scan.json`), JSON.stringify({ scanner: "clap-qualify", version: "0.1.0", files: [{ path: fileOf(id), sha256: fileSha256(fileOf(id)), plugins: [plugin(id)] }] }));
  writeFileSync(join(root, "probe.json"), PROBE);
  // every file the probe runner was asked to measure, one a line: "never a scan" is read here
  const measured = join(root, "measured.log");
  // the words each of those runs was started with, one run a line
  const started = join(root, "started.log");
  const script = (name: string, body: string): string => {
    const p = join(root, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const scanner = script("clap-qualify", `cat ${JSON.stringify(root)}/"$(basename "$2")".scan.json`);
  const interposer = join(root, "rt_interpose.so");
  writeFileSync(interposer, "");
  const runner = script(
    "probe-runner",
    `${DESCRIBE_STAND_IN}
echo "$*" >> ${JSON.stringify(started)}
while [ "$1" != "--out" ]; do shift; done; o="$2"; shift 2; while [ "\${1#--}" != "$1" ]; do shift 2; done; f="$1"; id="$2"
echo "$f" >> ${JSON.stringify(measured)}
s=$(sha256sum "$f" | cut -d" " -f1)
sed -e "s|\\"id\\": \\"org.example.plate\\"|\\"id\\": \\"$id\\"|" -e "s|/usr/lib64/clap/example-plate.clap|$f|" -e "s|356902794a4eec2122989e072271ef995968131145db918d9a3084ce582f244b|$s|g" -e "s|\\"example-plate.clap\\"|\\"$(basename "$f")\\"|g" ${JSON.stringify(join(root, "probe.json"))} > "$o"`,
  );
  const hostd = script("plugin-hostd", `while [ "$1" != "--pin-files" ]; do shift; done; u="$2"; p="\${u#${CLAP_PREFIX}}"; p="\${p%#*}"; echo "root $(dirname "$p")"; echo "file $(basename "$p")"`);
  const env = { ...process.env, OMX_CLAP_QUALIFY: scanner, OMX_RT_INTERPOSE: interposer, OMX_PROBE_RUNNER: runner, PLUGIN_HOSTD: hostd } as Record<string, string>;
  const flags = [
    "--config", "/dev/null", "--clap-path", clap, "--lv2-path", join(root, "lv2"), "--lv2-extra", "",
    "--descriptor-dir", join(out, "descriptors"), "--state-file", join(out, "state.json"),
    "--budget-s", "4", "--settle-s", "0", "--no-distributed",
  ];
  const settings = (extra: readonly string[] = []) => {
    const sp = splitPathFlags([...flags, ...extra]);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, env, "/home/u", undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    return { settings: r.settings, args: args.args };
  };
  const pins = (): string[] => {
    const file = join(out, "state.json");
    if (!existsSync(file)) return [];
    return statePins(file).map((p) => p.uri);
  };
  const descriptors = (): string[] => (existsSync(join(out, "descriptors")) ? readdirSync(join(out, "descriptors")) : []);
  const measuredFiles = (): string[] => (existsSync(measured) ? [...new Set(readFileSync(measured, "utf8").split("\n").filter((l) => l !== ""))] : []);
  const runs = (): string[][] => (existsSync(started) ? readFileSync(started, "utf8").split("\n").filter((l) => l !== "").map((l) => l.split(" ")) : []);
  return { root, env, flags, fileOf, out, settings, pins, descriptors, measuredFiles, runs };
}

