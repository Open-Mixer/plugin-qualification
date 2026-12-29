// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A step the program can write is a word of the domain the store checks it against. The store's writer refuses a record whose
 * `run.steps[].step`, `.result` or `.code` is no word of QUALIFICATION_RUN_STEPS, QUALIFICATION_STEP_RESULTS or
 * QUALIFICATION_STEP_CODES (the store spec's section 3.4), and refuses it for good: the sync ends failed and the plugin stays
 * unmeasured. 2026-12-02 the program learned the `slow-load` step and its two results; the domain was never told, and the one
 * test of the words (qualification-domain-store-words) holds the words of a fixture of records that had none of them.
 * This test holds the words the PROGRAM can write: every value of the constants the steps are made of. It reads the domain
 * this tree ships (contract.d), not an installed one, so a word added to the program without its item is red in the tree.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BASE_STEP_RESULT, ISOLATED_CODE, ISOLATED_RESULT, RUN_STEP, SLOW_LOAD_RESULT } from "./qualify-isolated.js";
import { POOL_CODE, POOL_RESULT } from "./qualify-pool.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const doc = JSON.parse(readFileSync(join(PKG, "contract.d", "qualification", "qualification.json"), "utf8")) as {
  components: { schemas: Record<string, { oneOf: { const: string }[] }> };
};
const wordsOf = (item: string): string[] => (doc.components.schemas[item]?.oneOf ?? []).map((w) => w.const);
const values = (o: Readonly<Record<string, string>>): string[] => Object.values(o);
/** The words of run_step.result the store takes from other domains: plugin-hostd's probe outcomes (`probe.*`). */
const otherDomains = (w: string): boolean => w.startsWith("probe.");

describe("every step the program can write is a word of the qualification domain", () => {
  const written: Record<string, string[]> = {
    QUALIFICATION_RUN_STEPS: values(RUN_STEP),
    QUALIFICATION_STEP_RESULTS: [...values(ISOLATED_RESULT), ...values(SLOW_LOAD_RESULT), ...values(POOL_RESULT), ...values(BASE_STEP_RESULT)],
    QUALIFICATION_STEP_CODES: [...values(ISOLATED_CODE), ...values(POOL_CODE)],
  };
  for (const [item, words] of Object.entries(written)) {
    it(`${item} holds every word the program writes`, () => {
      expect(words.length).toBeGreaterThan(0);
      const have = wordsOf(item);
      expect(have.length, `${item} is not an item of the domain`).toBeGreaterThan(0);
      expect(words.filter((w) => !otherDomains(w) && !have.includes(w)).sort()).toEqual([]);
    });
  }
});
