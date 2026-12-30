// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A `.clap` that declares several plugin ids: the sync keeps one record and one pin per id, each with the file's path,
 * and its summary counts every id. The scanner and the probe runner are stand-ins (shell scripts) so the test needs
 * no native build: the scan lists two ids, the runner answers with the probe output of the id it was asked for.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { clapMachine, settingsOfMachine } from "./clap-machine.support.js";
import { runSync } from "./qualify-sync.js";
import { QualificationStore } from "./qualification-store.js";
import { fakeStore } from "./store-fake.support.js";
import { statePins } from "./sync-pins.support.js";
import { clapAddress } from "./hosting-suitability.js";

/** The qualification store of the test: a stand-in that follows the commands' documented interface. */
let fake = fakeStore();
beforeEach(() => {
  fake = fakeStore();
});
const store = (): QualificationStore => new QualificationStore("user", { run: fake.run });

const scratch = mkdtempSync(join(tmpdir(), "qualify-sync-multi-id-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("a .clap that declares two plugin ids", () => {
  it("yields two records and two pins, each with the file's path, and the summary counts both", async () => {
    const ids = ["studio.kx.distrho.MVerb", "studio.kx.distrho.3BandEQ"];
    const m = clapMachine(scratch, ids);
    const settings = settingsOfMachine(m);
    const lines: string[] = [];
    const summary = await runSync(settings, { qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    const said = lines.join("\n");
    const file = join(m.clap, "multi.clap");
    const pins = statePins(join(m.out, "state.json"));
    expect(pins.map((p) => p!.uri).sort(), said).toEqual(ids.map((id) => clapAddress(file, id)).sort());
    // the files of each pin are plugin-hostd's (plugin-qualification#228), not the probe's: the one it adds is held
    for (const p of pins) expect(p!.files.map((f) => f.path).sort(), said).toEqual(["multi.clap", "multi.clap.resources"]);
    expect(fake.user().map((r) => r.uri).sort()).toEqual([...ids].sort());
    // no record is a file: the sync wrote the store and nothing else
    expect(readdirSync(m.out).filter((f) => /\.(qualification|probe|unmeasured)\.json$/.test(f))).toEqual([]);
    expect(summary?.qualified, said).toBe(2);
    // the next run finds both recorded as they are
    const again = await runSync(settings, { qualificationStore: store(), env: m.env, log: () => {} });
    expect([again?.skipped, again?.qualified]).toEqual([2, 0]);
  });

  it("a bundle with one id keeps the key it always had, clap:<path>#<id>", async () => {
    const m = clapMachine(scratch, ["org.example.one"]);
    const settings = settingsOfMachine(m);
    const summary = await runSync(settings, { qualificationStore: store(), env: m.env, log: () => {} });
    const pins = statePins(join(m.out, "state.json"));
    expect(pins.map((p) => p!.uri)).toEqual([clapAddress(join(m.clap, "multi.clap"), "org.example.one")]);
    expect(summary?.qualified).toBe(1);
    expect(fake.user().map((r) => r.uri)).toEqual(["org.example.one"]);
  });
});
