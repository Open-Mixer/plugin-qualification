// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * `plugin-qualify-sync --plugin <target>`: one plugin, never a scan (omx-panel docs/descriptions-store.md, sections 7, 11
 * and 13 lane 6; plugin-qualification#151). Two `.clap` files lie on the search path; `--plugin A` gives A a record, a pin and a
 * descriptor and B none, under the same lock a scan takes. `--under-load` (plugin-hostd's ask, while the engine plays)
 * marks the run with the qualify domain's run condition `measured-under-load`: its figures never reach the store as a
 * quiet machine's, so the planner reads the plugin's cost as unknown, and the next idle scan measures it again whole.
 * The scanner, the probe runner and plugin-hostd are stand-ins (shell scripts), as in qualify-sync-multi-id.test.ts.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { parsePinLine } from "./pins-file.js";
import { fileSha256, MEASURED_UNDER_LOAD, parseSyncArgs, readSyncState, resolveSyncSettings, runSync } from "./qualify-sync.js";
import { searchPathClause, searchPathOf, splitPathFlags } from "./hostd-search-path.support.js";
import { QualificationStore } from "./qualification-store.js";
import { fakeStore } from "./store-fake.support.js";
import { statePins } from "./sync-pins.support.js";
import { DESCRIBE_STAND_IN } from "./describe-stand-in.support.js";
import { CLAP_PREFIX, clapAddress } from "./hosting-suitability.js";

let fake = fakeStore();
beforeEach(() => {
  fake = fakeStore();
});
const store = (): QualificationStore => new QualificationStore("user", { run: fake.run });

import { PKG, scratch, stands, A, B } from "./one-plugin-stands.support.js";

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("plugin-qualify-sync --plugin: one plugin, never a scan", () => {
  it("gives A a record, a pin and a descriptor and B none; B is never measured", async () => {
    const m = stands();
    const target = clapAddress(m.fileOf(A), A);
    const { settings, args } = m.settings(["--plugin", target]);
    expect(args.plugin).toBe(target);
    const lines: string[] = [];
    const summary = await runSync(settings, { plugin: args.plugin, qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    const said = lines.join("\n");
    expect(m.measuredFiles(), said).toEqual([m.fileOf(A)]);
    expect(m.pins(), said).toEqual([target]);
    expect(fake.user().map((r) => r.uri), said).toEqual([A]);
    expect(m.descriptors().some((f) => f.includes(A)), said).toBe(true);
    expect(m.descriptors().some((f) => f.includes(B)), said).toBe(false);
    expect(Object.keys(readSyncState(settings.stateFile).entries)).toEqual([clapAddress(m.fileOf(A))]);
    expect(summary?.qualified, said).toBe(1);
    // a scan afterwards takes B and finds A recorded as it is
    const scan = await runSync(m.settings().settings, { qualificationStore: store(), env: m.env, log: () => {} });
    expect([scan?.qualified, scan?.skipped]).toEqual([1, 1]);
    expect(m.pins().sort()).toEqual([target, clapAddress(m.fileOf(B), B)].sort());
  });

  it("a target on no search path measures nothing and says so", async () => {
    const m = stands();
    const { settings } = m.settings();
    const lines: string[] = [];
    const summary = await runSync(settings, { plugin: "clap:/nowhere/x.clap#x", qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    expect(summary?.pluginAbsent).toBe("clap:/nowhere/x.clap#x");
    expect(m.measuredFiles()).toEqual([]);
    expect(m.pins()).toEqual([]);
    expect(lines.join("\n")).toContain("clap:/nowhere/x.clap#x: no plugin on the search path is this target; nothing was measured");
  });

  it("run as non-root (no --system) writes no system path", () => {
    const sp = splitPathFlags(["--config", "/dev/null", "--plugin", "urn:x", "--clap-path", "/c", "--lv2-path", "/l"]);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, { XDG_STATE_HOME: "" }, "/home/u", undefined, undefined, searchPathOf(sp.lv2, sp.clap));
    if (!r.ok) throw new Error(r.error);
    expect(r.settings.system).toBe(false);
    for (const p of [r.settings.stateFile, r.settings.descriptorDir]) expect(p.startsWith("/home/u/"), p).toBe(true);
  });

  it("--under-load marks the run measured-under-load: no figure reaches the store, and the next idle scan measures it again whole", async () => {
    const m = stands();
    const target = clapAddress(m.fileOf(A), A);
    const { settings, args } = m.settings(["--plugin", target, "--under-load"]);
    expect(args.underLoad).toBe(true);
    const lines: string[] = [];
    await runSync(settings, { plugin: args.plugin, underLoad: true, qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    const said = lines.join("\n");
    expect(readSyncState(settings.stateFile).entries[clapAddress(m.fileOf(A))]?.runCondition, said).toBe(MEASURED_UNDER_LOAD);
    // its verdict is used (the pin); its cost is unknown to the planner (no record of it in the store)
    expect(m.pins(), said).toEqual([target]);
    expect(fake.user(), said).toEqual([]);
    // the next scan with the engine idle replaces it whole
    const scan = await runSync(m.settings().settings, { qualificationStore: store(), env: m.env, log: () => {} });
    expect(scan?.qualified).toBe(2);
    expect(readSyncState(settings.stateFile).entries[clapAddress(m.fileOf(A))]?.runCondition).toBeUndefined();
    expect(fake.user().map((r) => r.uri).sort()).toEqual([A, B]);
  });

  it.each([
    { said: ["--quiet-machine"], quiet: true, what: "the word reaches every run of the probe" },
    { said: [], quiet: false, what: "a scan started without it, by root too, keeps every run below the audio threads" },
  ])("--quiet-machine $said: $what", ({ said, quiet }) => {
    const m = stands();
    const { argv, lv2, clap } = splitPathFlags([...m.flags, "--plugin", clapAddress(m.fileOf(A), A), ...said]);
    // the program itself asks plugin-hostd for the search path, and for a plugin's files as before
    const hostd = join(m.root, "plugin-hostd-with-path");
    writeFileSync(hostd, `#!/bin/sh\n${searchPathClause(lv2, clap)}\nexec ${JSON.stringify(m.env["PLUGIN_HOSTD"])} "$@"\n`, { mode: 0o755 });
    const env = { ...m.env, PLUGIN_HOSTD: hostd, HOME: m.root, PLUGIN_DB_STORE: join(m.root, "store") };
    const r = spawnSync(process.execPath, [join(PKG, "bin", "plugin-qualify-sync.mjs"), ...argv], { encoding: "utf8", env });
    const runs = m.runs();
    expect(runs.length, r.stderr).toBeGreaterThan(0);
    for (const words of runs) expect([words[0], words.includes("--quiet-machine")], words.join(" ")).toEqual(["run", quiet]);
  });

  it("a machine cannot be quiet and under load", () => {
    const both = parseSyncArgs(["--plugin", "urn:x", "--under-load", "--quiet-machine"]);
    expect(both).toEqual({ ok: false, error: "--under-load says that sound plays and --quiet-machine that none does: one of the two" });
  });

  it("--under-load goes only with --plugin, and --plugin with no other pass", () => {
    expect(parseSyncArgs(["--under-load"])).toEqual({ ok: false, error: "--under-load marks plugin-hostd's ask: it goes with --plugin only" });
    expect(parseSyncArgs(["--plugin", "urn:x", "--rejudge"]).ok).toBe(false);
    expect(parseSyncArgs(["--plugin"])).toEqual({ ok: false, error: "--plugin needs a value" });
  });

  it("measured-under-load is the qualify domain's run condition, the word the record carries", () => {
    const doc = JSON.parse(readFileSync(join(PKG, "contract.d", "qualify", "qualify.json"), "utf8")) as { components: { schemas: Record<string, { "x-kind": string; oneOf: { const: string }[] }> } };
    const item = doc.components.schemas["QUALIFY_RUN_CONDITIONS"];
    expect(item?.["x-kind"]).toBe("words");
    expect(item?.oneOf.map((w) => w.const)).toEqual([MEASURED_UNDER_LOAD]);
    expect(MEASURED_UNDER_LOAD).toBe("measured-under-load");
  });
});
