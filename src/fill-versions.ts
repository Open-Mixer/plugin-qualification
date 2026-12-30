// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * `plugin-qualify-sync --fill-versions` (plugin-qualification#155): the version of the CLAP records written before the sync
 * put it there. It is filled only where something that is of the record's very bytes states it, and measures nothing:
 *
 * 1. an installed `.clap` with the record's digest, scanned now;
 * 2. else a stored descriptor of the plugin whose name carries the first 12 digits of that digest (it holds no more).
 *
 * Everywhere else the version stays not known, and the run says so.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { CLAP_SCAN_TIMEOUT_S } from "./qualify-declarations.js";
import { clapDigests, runClapScanOfBytes, scannedFile } from "./clap-scan-run.js";
import { ensure } from "./contract-check.js";
import type { ProbeOutput } from "./probe-output.js";
import type { QualificationRecord } from "./qualification-record.js";
import { keyLabel, shadowKeyOf, type ShadowKey, type StoredRecord } from "./qualification-store.js";

/** The digits of the binary's digest in a descriptor's file name (tools/descriptors.py, DESCRIPTOR_HASH_PREFIX). */
const DESCRIPTOR_NAME = /-([0-9a-f]{12})\.json$/;
const HASH_DIGITS = 12;

/** What the run did, over the CLAP records of the layer: `known` had a version before it. */
export interface FilledVersions {
  readonly filled: number;
  readonly known: number;
  readonly unknown: number;
  /** The writer refused the record with its version: it stands as it was. */
  readonly refused: number;
}

export interface FillVersionsInput {
  /** The records of the layer the run writes, and no other layer's. */
  readonly records: readonly StoredRecord[];
  /** The installed `.clap` files, by absolute path. */
  readonly clapFiles: readonly string[];
  readonly descriptorDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly budgetS: number;
  readonly log: (line: string) => void;
  /** Puts a record in the layer; the refusal in words when the writer refuses it. */
  readonly put: (key: ShadowKey, record: QualificationRecord) => string | undefined;
}

/** The versions stated for a plugin's bytes: more than one is a contradiction, and none of them is taken. */
class Stated {
  private readonly versions = new Map<string, Set<string>>();

  /** PRE: none (an empty version is a plugin that states none, and adds nothing). POST: none: the one version is among those stated. */
  add(digest: string, id: string, version: string): void {
    if (version === "") return;
    const key = `${digest}\0${id}`;
    this.versions.set(key, (this.versions.get(key) ?? new Set()).add(version));
  }

  /** PRE: none (any digest and id). POST: none: the version when just one was stated, else undefined. */
  of(digest: string, id: string): string | undefined {
    const said = [...(this.versions.get(`${digest}\0${id}`) ?? [])];
    return said.length === 1 ? said[0] : undefined;
  }
}

/**
 * What one installed file states, by the digests it is known by: the file is loaded only when it has one of those wanted.
 * PRE: none (a file that cannot be read or scanned, or whose bytes changed while it was scanned, throws).
 * POST: none: nothing for a file of other digests, else a version, which may be empty, for each plugin that could be read.
 */
function statedByFile(file: string, wanted: (digest: string) => boolean, env: FillVersionsInput["env"], budgetS: number): { readonly digests: readonly string[]; readonly id: string; readonly version: string }[] {
  const digests = clapDigests(file, env);
  if (!digests.some(wanted)) return [];
  const scan = runClapScanOfBytes(file, env, budgetS, digests);
  const scanned = scannedFile(scan.run, file);
  if ("error" in scanned) throw new Error(scanned.error);
  if ("unknown" in scan) throw new Error(scan.unknown);
  return scanned.plugins.flatMap((p) => ("error" in p ? [] : [{ digests: [...new Set(digests)], id: p.id, version: p.version }]));
}

/** The version a CLAP plugin's own file states, for a probe output that does not name it; undefined when it is not known. */
export type StatedVersion = (output: Pick<ProbeOutput, "plugin" | "binary">) => string | undefined;

/**
 * The reader of the version a probe output leaves out: from the file at the output's path, when it still holds the bytes that
 * were measured. Each file is scanned once.
 * PRE: `log` takes a line (a TypeError otherwise).
 * POST: the reader answers the text the file states, exactly, and never an empty one (checked); undefined for an LV2 plugin, a
 * path that is not absolute, a file that is gone, of other bytes or not to be scanned (`log` says why), and a plugin that states none.
 */
export function clapVersionReader(env: FillVersionsInput["env"], log: (line: string) => void): StatedVersion {
  if (typeof log !== "function") throw new TypeError("clapVersionReader: a log is given");
  const read = new Map<string, ReadonlyMap<string, string>>();
  return ({ plugin, binary }) => {
    if (plugin.format !== "clap" || !binary.path.startsWith("/") || !existsSync(binary.path)) return undefined;
    const at = `${binary.path}\0${binary.sha256}`;
    if (!read.has(at)) {
      let versions = new Map<string, string>();
      try {
        versions = new Map(statedByFile(binary.path, (d) => d === binary.sha256, env, CLAP_SCAN_TIMEOUT_S).map((s) => [s.id, s.version]));
      } catch (e) {
        log(`${binary.path}: no version read: ${(e as Error).message}`);
      }
      read.set(at, versions);
    }
    const version = read.get(at)!.get(plugin.id) || undefined;
    ensure(version !== "", "clapVersionReader: a version is stated or not known, never empty");
    return version;
  };
}

/**
 * The versions the installed files state, of the digests asked for. Only a file with one of them is loaded, and one whose
 * bytes changed while it was scanned states nothing.
 * PRE: none (a file that cannot be read or scanned is said in the log and states nothing).
 * POST: none: what the scans state, by digest and id.
 */
function installedVersions(input: FillVersionsInput, wanted: ReadonlySet<string>): Stated {
  const stated = new Stated();
  for (const file of input.clapFiles) {
    try {
      for (const s of statedByFile(file, (d) => wanted.has(d), input.env, input.budgetS)) for (const d of s.digests) stated.add(d, s.id, s.version);
    } catch (e) {
      input.log(`${file}: no version read: ${(e as Error).message}`);
    }
  }
  return stated;
}

/**
 * The versions the stored CLAP descriptors state, by the 12 digits their names carry, of the digits asked for.
 * PRE: none (a directory that is not there holds no descriptor; a file that is not one is said in the log).
 * POST: none: what the descriptors' own bodies state, never what a file name says.
 */
function describedVersions(input: FillVersionsInput, wanted: ReadonlySet<string>): Stated {
  const stated = new Stated();
  let names: string[];
  try {
    names = readdirSync(input.descriptorDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") input.log(`${input.descriptorDir}: no descriptor read: ${(e as Error).message}`);
    return stated;
  }
  for (const name of names) {
    const digits = DESCRIPTOR_NAME.exec(name)?.[1];
    if (digits === undefined || !wanted.has(digits)) continue;
    try {
      const plugin = (JSON.parse(readFileSync(join(input.descriptorDir, name), "utf8")) as { plugin?: { format?: unknown; id?: unknown; version?: unknown } }).plugin;
      if (plugin?.format === "clap" && typeof plugin.id === "string" && typeof plugin.version === "string") stated.add(digits, plugin.id, plugin.version);
    } catch (e) {
      input.log(`${join(input.descriptorDir, name)}: no version read: ${(e as Error).message}`);
    }
  }
  return stated;
}

/**
 * The version put in every CLAP record of the layer that has none and whose bytes something states it of.
 * PRE: every record is of the user layer, the one the writer writes; a base record is refused by a throw before any put.
 * POST: each CLAP record is counted once (checked); a record with a version is never put, and one filled differs by it alone.
 */
export function fillVersions(input: FillVersionsInput): FilledVersions {
  if (input.records.some((r) => r.layer !== "user")) throw new TypeError("fillVersions: only the user layer's records are filled");
  const clap = input.records.filter((r) => r.format === "clap");
  const without = clap.filter((r) => !r.record.testedVersion);
  const count = { filled: 0, known: clap.length - without.length, unknown: 0, refused: 0 };
  if (without.length > 0) {
    const installed = installedVersions(input, new Set(without.map((r) => r.sha256)));
    const described = describedVersions(input, new Set(without.map((r) => r.sha256.slice(0, HASH_DIGITS))));
    for (const r of without) {
      const key = shadowKeyOf(r);
      const testedVersion = installed.of(r.sha256, r.uri) ?? described.of(r.sha256.slice(0, HASH_DIGITS), r.uri);
      if (testedVersion === undefined) {
        count.unknown++;
        input.log(`version: ${keyLabel(key)}: not known: no installed file and no one descriptor of these bytes states it`);
      } else if (input.put(key, { ...r.record, testedVersion }) === undefined) {
        count.filled++;
        input.log(`version: ${keyLabel(key)}: ${testedVersion}`);
      } else count.refused++;
    }
  }
  ensure(count.filled + count.known + count.unknown + count.refused === clap.length, "fillVersions: each CLAP record is counted once");
  return count;
}
