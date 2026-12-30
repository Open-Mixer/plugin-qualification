// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The record of a plugin whose files are in no record, by the version it states (plugin-qualification#155): a rebuild of one
 * version is the same plugin. plugin-hostd reads versions by the same rule.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { runClapScan, scannedFile } from "./clap-scan-run.js";
import { ensure } from "./contract-check.js";
import { outcomeOfVerdict } from "./distributed-records.js";
import { keyId, shadowKeyOf, type StoredRecord } from "./qualification-store.js";
import { RATING_SEVERITY, type SuitabilityRating } from "./rating.js";
import { toolsDir } from "./tool-paths.js";

/** The time lilv has for one bundle. */
const LV2_VERSION_TIMEOUT_MS = 30_000;

/**
 * Whether a version says anything about a build: a text of more than zeros and dots.
 * PRE: none (anything that is no text says nothing).
 * POST: none: the answer is the text's own.
 */
export function versionKnown(version: unknown): version is string {
  return typeof version === "string" && /[^0.]/.test(version);
}

/**
 * How bad a record's verdict for `host` is: the rating's own severity ({@link RATING_SEVERITY}), a verdict that measured nothing
 * or says another word read as `unknown`, a crash above them all.
 * PRE: the record has a verdict for `host`; a TypeError otherwise.
 * POST: none: a higher number is a worse verdict.
 */
function severity(r: StoredRecord, host: string): number {
  const v = r.record.verdicts.find((x) => x.host === host);
  if (v === undefined) throw new TypeError(`severity: the record has no verdict for ${host}`);
  return outcomeOfVerdict(v) === "crashed" ? RATING_SEVERITY.unsuitable + 1 : (v.measured ? RATING_SEVERITY[v.rating as SuitabilityRating] : undefined) ?? RATING_SEVERITY.unknown;
}

/**
 * The record of a plugin that decides for the version installed: the one measured last, a crash or a refusal included; of two
 * of one time the worse, then the first by key. A record that does not say its version, when it was measured, or a verdict for
 * `host` is passed over.
 * PRE: `version` is a known one ({@link versionKnown}) and the records are of one plugin; anything else is refused by a throw.
 * POST: the record is one of those given, of that very version, and none of it was measured later (checked).
 */
export function newestOfVersion(records: readonly StoredRecord[], version: string, host: string): StoredRecord | undefined {
  if (!versionKnown(version)) throw new TypeError(`newestOfVersion: a known version is given, not '${version}'`);
  if (records.some((r) => r.uri !== records[0]!.uri || r.format !== records[0]!.format)) throw new TypeError("newestOfVersion: the records are of one plugin");
  const time = (r: StoredRecord): number => Date.parse(r.record.measuredAt);
  const usable = records.filter((r) => r.record.testedVersion === version && !Number.isNaN(time(r)) && r.record.verdicts.some((v) => v.host === host));
  const idOf = (r: StoredRecord): string => keyId(shadowKeyOf(r));
  const newest = [...usable].sort((a, b) => time(b) - time(a) || severity(b, host) - severity(a, host) || (idOf(a) < idOf(b) ? -1 : 1))[0];
  ensure(newest === undefined || usable.every((r) => time(r) <= time(newest)), "newestOfVersion: no record of the version was measured later");
  return newest;
}

/**
 * The version of every plugin of an installed `.clap`, by id, as the scanner reads it from the file.
 * PRE: `file` is an absolute path (else a throw).
 * POST: one version or more, every one known (checked); `undefined` when the file cannot be scanned, lists nothing, or one of its
 * plugins could not be read or states no version: `log` says why it could not be scanned.
 */
export function installedClapVersions(file: string, env: Readonly<Record<string, string | undefined>>, budgetS: number, log: (line: string) => void): ReadonlyMap<string, string> | undefined {
  if (!file.startsWith("/")) throw new TypeError("installedClapVersions: an absolute path is given");
  const versions = new Map<string, string>();
  try {
    const scanned = scannedFile(runClapScan(file, env, budgetS), file);
    if ("error" in scanned) throw new Error(scanned.error);
    for (const p of scanned.plugins) {
      if ("error" in p || !versionKnown(p.version)) return undefined;
      versions.set(p.id, p.version);
    }
  } catch (e) {
    log(`${file}: no version read: ${(e as Error).message}`);
    return undefined;
  }
  ensure([...versions.values()].every(versionKnown), "installedClapVersions: every version is known");
  return versions.size === 0 ? undefined : versions;
}

/** The version an installed LV2 plugin states, `minor.micro`, or `undefined`. A stand-in in tests. */
export type Lv2Version = (uri: string, bundle: string) => string | undefined;

/**
 * lilv's answer over the plugin's bundle alone (`tools/lv2_resolve.py --version`).
 * PRE: `uri` and `bundle` are not empty (else a throw).
 * POST: a known version (checked), or `undefined`: none is stated, only one of its two numbers is, or lilv could not say.
 */
export const LILV_VERSION: Lv2Version = (uri, bundle) => {
  if (uri === "" || bundle === "") throw new TypeError("LILV_VERSION: a uri and its bundle are given");
  const r = spawnSync("python3", [join(toolsDir(), "lv2_resolve.py"), "--version", bundle, uri], { encoding: "utf8", timeout: LV2_VERSION_TIMEOUT_MS, killSignal: "SIGKILL" });
  const said = r.error === undefined && r.status === 0 ? r.stdout.trim() : undefined;
  const version = versionKnown(said) ? said : undefined;
  ensure(version === undefined || versionKnown(version), "LILV_VERSION: a version is a known one");
  return version;
};
