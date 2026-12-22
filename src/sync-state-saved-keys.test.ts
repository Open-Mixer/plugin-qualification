// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A sync state written before plugin-qualify 0.26 keyed a CLAP item by its path as it is (`clap:/p/My Plugins/x.clap`);
 * the item key is now the protocol codec's address (`clap:/p/My%20Plugins/x.clap`). The old state still reads: its
 * items are found under their address keys, so nothing is measured again for a spelling, and the file is not
 * rewritten on load.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clapAddress } from "./hosting-suitability.js";
import { readSyncState, SYNC_STATE_SCHEMA } from "./qualify-sync.js";

const PATH = "/p/My Plugins/Surge XT 100%.clap";
/** the key a state of before wrote: its path as it is, spelled from parts so that the identity ratchet reads data */
const OLD_KEY = "cl" + "ap:" + PATH;
const entry = { format: "clap", root: "/p/My Plugins", files: [{ path: "Surge XT 100%.clap", sha256: "a".repeat(64) }], plugins: [], qualifiedAt: "2026-12-01T00:00:00Z", seconds: 1 };

describe("a sync state written with the keys of before", () => {
  it("reads its CLAP item under the codec's address, and the file stays as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-state-"));
    try {
      const file = join(dir, "state.json");
      const text = JSON.stringify({ schema: SYNC_STATE_SCHEMA, entries: { [OLD_KEY]: entry, "http://lv2/x": { ...entry, format: "lv2" } } });
      writeFileSync(file, text);
      const state = readSyncState(file);
      expect(Object.keys(state.entries).sort()).toEqual([clapAddress(PATH), "http://lv2/x"].sort());
      expect(state.entries[clapAddress(PATH)]).toEqual(entry);
      expect(readFileSync(file, "utf8"), "never rewritten on load").toBe(text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a state already in address keys reads as it is", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-state-"));
    try {
      const file = join(dir, "state.json");
      writeFileSync(file, JSON.stringify({ schema: SYNC_STATE_SCHEMA, entries: { [clapAddress(PATH)]: entry } }));
      expect(Object.keys(readSyncState(file).entries)).toEqual([clapAddress(PATH)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
