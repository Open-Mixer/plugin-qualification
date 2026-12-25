// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * What plugin-qualify's judgement declares once and writes into every record (and so into every judged layer): the
 * latency line (the qualification domain's) and the rules a record was judged by (openmixer plugin-system design 7.15, plugin-db records.md).
 */
import { readFileSync } from "node:fs";
import { ensure } from "./contract-check.js";
import { qualificationDomain } from "./qualification-domain.js";

/** The qualification domain's item that IS the latency line: the one number, read by plugin-qualify and the console alike. */
export const LATENCY_LINE_ITEM = "QUALIFICATION_LATENCY_LINE_MS";

/**
 * The latency line, in milliseconds: the qualification domain's {@link LATENCY_LINE_ITEM}, read from the domain in use and
 * written into every record and judged layer. No copy of the number lives in the source (owner ruling 2026-12-21).
 * PRE: none (a domain in use with no such item, no scalar or another unit is refused by throw, naming the item).
 * POST: a finite number of milliseconds above 0.
 */
export function latencyLineMs(): number {
  const ms = qualificationDomain().scalar(LATENCY_LINE_ITEM, "ms");
  ensure(Number.isFinite(ms) && ms > 0, "latencyLineMs: a finite line above 0 ms");
  return ms;
}

/** A measured latency in milliseconds at its rate, rounded to the microsecond. */
export const latencyMsOf = (frames: number, rate: number): number => Math.round((frames * 1e9) / rate) / 1e6;

export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** The rules a plugin-qualify of this version judges by: `plugin-qualify-rules/<major>.<minor>`. */
export function judgementRules(version: string = VERSION): string {
  const m = /^(\d+)\.(\d+)\.\d+/.exec(version);
  if (m === null) throw new Error(`judgementRules: ${JSON.stringify(version)} is no version`);
  return `plugin-qualify-rules/${m[1]}.${m[2]}`;
}
