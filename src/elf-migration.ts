// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A stored record of whole files' digests, carried over to plugin-db's `elf-load/1` (the qualification store spec's section
 * 3.8; owner ruling 2026-11-30: migrate, keep old, measure nothing). When the installed files are the very ones a record was
 * measured on (every `file/1` entry of an ELF file is the installed file's whole-file digest), the record holds for them
 * whatever the digest scheme: it is the SAME record with each such entry's `sha256` replaced by the installed file's
 * `elf-load/1` digest and its scheme stated, and its key (the binary entry's digest) following. Nothing is hashed here: the
 * digests are `pin_digest`'s (plugin-db's `pin.h`), handed in.
 */
import type { QualificationRecord } from "./qualification-record.js";
import { FILE_SCHEME_ELF_LOAD, FILE_SCHEME_FILE, fileSchemeOf } from "./qualify-declarations.js";

/**
 * The record carried over: each entry of `words` (the pin words of the `file/1` entries that matched an ELF file) takes the
 * installed file's `elf-load/1` digest, `now` (plugin-hostd's pin list as it is on the machine), and the key follows the binary entry.
 * `undefined` when no entry changes.
 */
export function migratedRecord(record: QualificationRecord, words: readonly string[], now: readonly { readonly path: string; readonly sha256: string; readonly scheme?: string }[]): { readonly record: QualificationRecord; readonly sha256: string } | undefined {
  const changed = new Set(words);
  const files = record.binary.files.map((f) => {
    const n = now.find((d) => d.path === f.path);
    return changed.has(f.path) && fileSchemeOf(f) === FILE_SCHEME_FILE && n?.scheme === FILE_SCHEME_ELF_LOAD ? { ...f, sha256: n.sha256, scheme: FILE_SCHEME_ELF_LOAD } : f;
  });
  if (files.every((f, i) => f === record.binary.files[i])) return undefined;
  const key = files.find((f) => f.path === record.binary.path)?.sha256 ?? record.binary.sha256;
  return { record: { ...record, binary: { ...record.binary, sha256: key, files } }, sha256: key };
}

/**
 * Whether `old` is the record `kept` was carried over from: the same measurement (its plugin, its binary's layout and the
 * probe output it judged), with the binary stated `file/1` in `old` and `elf-load/1` in `kept`. The other files say nothing
 * here: `kept` follows the plugin into another bundle (plugin-qualification#136) and `old` does not. The verdicts say nothing
 * either: a record carried over is judged again under today's rules. The sync keeps the old rows of a plugin it carried over
 * (nothing is dropped), and prunes every other record of a kept plugin that is not its own.
 *
 * PRE: both records name their binary's files (lists); anything else is refused by a throw.
 * POST: none: the answer is a truth value.
 */
export function migratedFrom(old: QualificationRecord, kept: QualificationRecord): boolean {
  if (![old, kept].every((r) => Array.isArray(r.binary.files))) throw new TypeError("migratedFrom: two records, each with its binary's files, are given");
  const binaryIn = (r: QualificationRecord, scheme: string): boolean => r.binary.files.some((f) => f.path === r.binary.path && fileSchemeOf(f) === scheme);
  const measurement = (r: QualificationRecord): string => JSON.stringify([r.plugin, { ...r.binary, path: "", sha256: "", files: [] }, r.probe.sha256]);
  return binaryIn(old, FILE_SCHEME_FILE) && binaryIn(kept, FILE_SCHEME_ELF_LOAD) && measurement(old) === measurement(kept);
}
