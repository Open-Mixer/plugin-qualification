// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A machine with one `.clap` file, for tests of the sync: the scanner, the probe runner and plugin-hostd are stand-ins
 * (shell scripts), so no native build is needed. The scan lists the ids asked for, each with a version, and the runner
 * answers with a recorded probe output of the id it was asked for, which states no version, as the native probe's does not.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DESCRIBE_STAND_IN } from "./describe-stand-in.support.js";
import { ensure } from "./contract-check.js";
import { CLAP_PREFIX } from "./hosting-suitability.js";
import { parseSyncArgs, resolveSyncSettings, type SyncSettings } from "./qualify-sync.js";
import { splitPathFlags } from "./hostd-search-path.support.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The probe output the runner answers with, without the version the fixture was given by hand. */
const PROBE = readFileSync(join(PKG, "fixtures", "probe-output", "success-msi.json"), "utf8").replace(/^\s*"version": "1\.4\.2",\n/m, "");

/** One plugin of the scan. PRE: none (any id and version). POST: none: the fields the scan parser asks for. */
const plugin = (id: string, version: string) => ({
  id, name: id, vendor: "v", version, description: "d", url: "u", features: ["audio-effect"],
  params: [], audio_ports: { inputs: [], outputs: [] }, note_ports: { inputs: 0, outputs: 0 }, latency: 0,
});

export interface ClapMachine {
  readonly env: Record<string, string>;
  /** The directory that holds `multi.clap`. */
  readonly clap: string;
  readonly out: string;
  readonly flags: string[];
}

/**
 * The machine, in a new directory under `scratch`.
 * PRE: one id or more; anything else is refused by a throw.
 * POST: `multi.clap` is there, and the scan states `version` (`"1"` unless given; `""` is a plugin that states none) of each id.
 */
export function clapMachine(scratch: string, ids: readonly string[], version = "1"): ClapMachine {
  if (ids.length === 0) throw new TypeError("clapMachine: one plugin id or more");
  const root = mkdtempSync(join(scratch, "m-"));
  const clap = join(root, "clap");
  const out = join(root, "out");
  mkdirSync(clap);
  mkdirSync(join(root, "lv2"));
  writeFileSync(join(clap, "multi.clap"), "bytes of a bundle with several plugins");
  // a file beside the .clap that the daemon's stand-in names for its pins, which no probe output lists
  writeFileSync(join(clap, "multi.clap.resources"), "resources the daemon names");
  writeFileSync(join(root, "scan.json"), JSON.stringify({ scanner: "clap-qualify", version: "0.1.0", files: [{ path: join(clap, "multi.clap"), plugins: ids.map((id) => plugin(id, version)) }] }));
  writeFileSync(join(root, "probe.json"), PROBE);
  const script = (name: string, body: string): string => {
    const p = join(root, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const scanner = script("clap-qualify", `cat ${JSON.stringify(join(root, "scan.json"))}`);
  const interposer = join(root, "rt_interpose.so");
  writeFileSync(interposer, "");
  // plugin-hostd-probe run ... --out FILE <file> <id>: the fixture's probe output, for that file and that id
  const runner = script(
    "probe-runner",
    `${DESCRIBE_STAND_IN}
while [ "$1" != "--out" ]; do shift; done; o="$2"; shift 2; while [ "\${1#--}" != "$1" ]; do shift 2; done; f="$1"; id="$2"
s=$(sha256sum "$f" | cut -d" " -f1)
sed -e "s|\\"id\\": \\"org.example.plate\\"|\\"id\\": \\"$id\\"|" -e "s|/usr/lib64/clap/example-plate.clap|$f|" -e "s|356902794a4eec2122989e072271ef995968131145db918d9a3084ce582f244b|$s|g" -e "s|\\"example-plate.clap\\"|\\"$(basename "$f")\\"|g" ${JSON.stringify(join(root, "probe.json"))} > "$o"`,
  );
  // plugin-hostd --pin-files clap:<path>#<id>: the file and its directory, as the daemon's CLAP collector names them
  const hostd = script("plugin-hostd", `while [ "$1" != "--pin-files" ]; do shift; done; u="$2"; p="\${u#${CLAP_PREFIX}}"; p="\${p%#*}"; echo "root $(dirname "$p")"; echo "file $(basename "$p")"; echo "file multi.clap.resources"`);
  ensure(existsSync(join(clap, "multi.clap")), "clapMachine: the .clap is there");
  return {
    env: { ...process.env, OMX_CLAP_QUALIFY: scanner, OMX_RT_INTERPOSE: interposer, OMX_PROBE_RUNNER: runner, PLUGIN_HOSTD: hostd } as Record<string, string>,
    clap,
    out,
    flags: [
      "--config", "/dev/null", "--clap-path", clap, "--lv2-path", join(root, "lv2"), "--lv2-extra", "",
      "--descriptor-dir", join(out, "descriptors"), "--state-file", join(out, "state.json"),
      "--budget-s", "4", "--settle-s", "0", "--no-distributed",
    ],
  };
}

/**
 * The settings of a run on that machine, with more words of the command line when given.
 * PRE: words the command line takes; any other is refused by a throw.
 * POST: the settings scan the machine's own directory (checked).
 */
export function settingsOfMachine(m: ClapMachine, more: readonly string[] = []): SyncSettings {
  const sp = splitPathFlags([...m.flags, ...more]);
  const args = parseSyncArgs(sp.argv);
  if (!args.ok) throw new Error(args.error);
  const r = resolveSyncSettings(new Map(), args.args, m.env, "/home/u", undefined, undefined, sp.run);
  if (!r.ok) throw new Error(r.error);
  ensure(r.settings.clapDirs.includes(m.clap), "settingsOfMachine: the machine's directory is scanned");
  return r.settings;
}
