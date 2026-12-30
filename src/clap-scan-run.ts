// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/** The scan of one `.clap` file by clap-qualify, in a child of its own: the one way this package starts it for the sync. */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { parseClapScan, type ClapScanFile } from "./clap-loader.js";
import { clapQualifyTools } from "./clap-qualify.js";
import { ensure } from "./contract-check.js";
import { pinDigests, wholeFileDigests } from "./pin-digest.js";
import { withRunHome } from "./run-home.js";

/** The shortest clock of a scan, in seconds: the scanner's own clock of a file is under it. */
const SCAN_MIN_S = 35;

/**
 * The scanner's run over `file`, however it ended.
 * PRE: `budgetS` is a positive number of seconds (else a throw); clap-qualify is installed, else its own error is thrown.
 * POST: none: the child's end as it was, for the caller to read.
 */
export function runClapScan(file: string, env: Readonly<Record<string, string | undefined>>, budgetS: number): SpawnSyncReturns<string> {
  if (!(budgetS > 0)) throw new TypeError("runClapScan: a budget in seconds is given");
  const { tool } = clapQualifyTools(env, existsSync);
  return spawnSync(tool, ["--json", file], { encoding: "utf8", timeout: Math.max(budgetS, SCAN_MIN_S) * 1000, killSignal: "SIGKILL", maxBuffer: 64 << 20, env: withRunHome(process.env) });
}

/** The digests a record may know a file by: its own scheme's and the whole file's. PRE: none (an unreadable file throws). POST: none: two digests. */
export const clapDigests = (file: string, env: Readonly<Record<string, string | undefined>>): string[] => [...pinDigests([file], env), ...wholeFileDigests([file], env)];

/** A scan and the bytes it is of: `digests` is what the file is known by, or why nobody can say which bytes were scanned. */
export type ClapScanOfBytes = { readonly run: SpawnSyncReturns<string> } & ({ readonly digests: readonly string[] } | { readonly unknown: string });

/**
 * The scanner's run over `file` with the digests of the bytes it read: they are taken before and after it, so that what the
 * scan states is put on no other bytes. `before` is the digests when the caller has just taken them.
 * PRE: `before`, when given, is not empty (a TypeError otherwise); the rest as {@link runClapScan}, whose errors are thrown.
 * POST: digests only when the file had the same ones on both sides of the scan (checked); a digest that cannot be taken does not
 * stop the scan, it is `unknown` and why.
 */
export function runClapScanOfBytes(file: string, env: Readonly<Record<string, string | undefined>>, budgetS: number, before?: readonly string[]): ClapScanOfBytes {
  if (before !== undefined && before.length === 0) throw new TypeError("runClapScanOfBytes: the digests given are of the file");
  const taken = (): readonly string[] | Error => {
    try {
      return clapDigests(file, env);
    } catch (e) {
      return e as Error;
    }
  };
  const first = before ?? taken();
  const run = runClapScan(file, env, budgetS);
  const last = taken();
  for (const d of [first, last]) if (d instanceof Error) return { run, unknown: d.message };
  const [digests, after] = [first as readonly string[], last as readonly string[]];
  if (after.join() !== digests.join()) return { run, unknown: "the file changed while it was scanned" };
  ensure(digests.length > 0 && digests.every((d) => after.includes(d)), "runClapScanOfBytes: the digests are of the bytes scanned");
  return { run, digests };
}

/**
 * What a scan's run says of `file`.
 * PRE: `file` is an absolute path, as the scan was given it; a run that could not start or was killed throws its error.
 * POST: the file's entry; a scan with none of it throws.
 */
export function scannedFile(run: SpawnSyncReturns<string>, file: string): ClapScanFile {
  if (run.error !== undefined) throw run.error;
  const scanned = parseClapScan(run.stdout).files.find((f) => resolve(f.path) === file);
  if (scanned === undefined) throw new Error("the scan holds no entry for the file");
  return scanned;
}
