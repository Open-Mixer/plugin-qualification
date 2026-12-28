// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * AN LV2 PLUGIN IS THE ONE LILV LOADS, AND ITS RECORD IS KEYED BY ITS URI AND ITS BINARY (#199, option 1).
 *
 * An LV2 complement writes a replacing bundle (omx-complement-<bundle>.lv2) with lv2:microVersion one above and the
 * installed binary named by an absolute IRI and linked in. lilv, and every host built on it, loads the complement; the
 * sync took the first bundle a directory listing found, so the first complement write requalified the plugin and
 * pruned its records, and two hosts loaded two bundles of one plugin. The sync now asks lilv which bundle it takes,
 * over the whole search path, and a plugin whose binary is the same bytes keeps its record under the new bundle.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { storedFixture } from "./distributed-records.support.js";
import { elf, needsPinDigest } from "./elf.support.js";
import { HOSTING_CODE } from "./hosting-codes.generated.js";
import {
  LILV_RESOLVE, RECORD_LOST, SYNC_STATE_SCHEMA, digestFiles, discoverSyncItems, lv2DescriptorProblems, owesDescriptor, parseSyncArgs, recordsFollowPins, requalifyQueue, resolveSyncSettings, runSync, sameBinaryElsewhere, withDescriptorProblems,
  type FileDigest, type Lv2Resolve, type SyncSettings, type SyncState,
} from "./qualify-sync.js";
import { searchPathOf, splitPathFlags } from "./hostd-search-path.support.js";
import type { PinEntry } from "./pins-file.js";
import { wholeDigestsUnder } from "./pin-digest.js";
import { QualificationStore, type ShadowKey } from "./qualification-store.js";
import { fakeStore } from "./store-fake.support.js";

/** The qualification store of the test: a stand-in that follows the commands' documented interface. */
let fake = fakeStore();
beforeEach(() => {
  fake = fakeStore();
});
const store = (): QualificationStore => new QualificationStore("user", { run: fake.run });

const scratch = mkdtempSync(join(tmpdir(), "qualify-sync-lv2-resolve-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const URI = "urn:t:fx";

/** An installed bundle (micro 4) in a/ and its complement (micro 5, the installed binary by absolute IRI, linked in) in b/. */
function machine(bytes: string | Buffer = "the binary's bytes") {
  const root = mkdtempSync(join(scratch, "m-"));
  const a = join(root, "a"), b = join(root, "b");
  const installed = join(a, "fx.lv2"), complement = join(b, "omx-complement-fx.lv2");
  mkdirSync(installed, { recursive: true });
  mkdirSync(complement, { recursive: true });
  writeFileSync(join(installed, "fx.so"), bytes);
  const manifest = (binary: string) =>
    `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n<${URI}> a lv2:Plugin ; lv2:binary <${binary}> ; rdfs:seeAlso <fx.ttl> .\n`;
  const ttl = (micro: number) =>
    `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n<${URI}> a lv2:Plugin ; lv2:minorVersion 1 ; lv2:microVersion ${String(micro)} ;\n  lv2:port [ a lv2:InputPort, lv2:ControlPort ; lv2:index 0 ; lv2:symbol "g" ; lv2:name "G" ] .\n`;
  writeFileSync(join(installed, "manifest.ttl"), manifest("fx.so"));
  writeFileSync(join(installed, "fx.ttl"), ttl(4));
  writeFileSync(join(complement, "manifest.ttl"), manifest(`file://${join(installed, "fx.so")}`));
  writeFileSync(join(complement, "fx.ttl"), ttl(5));
  symlinkSync(join(installed, "fx.so"), join(complement, "fx.so"));
  return { root, a, b, installed, complement };
}

const takesComplement = (m: ReturnType<typeof machine>): Lv2Resolve => () => [{ uri: URI, bundle: m.complement, binary: join(m.installed, "fx.so") }];

/** The settings of a run over both directories, its state in the machine's own file. */
function settingsOf(m: ReturnType<typeof machine>): SyncSettings {
  const sp = splitPathFlags(["--lv2-path", `${m.a}:${m.b}`, "--lv2-extra", "", "--clap-path", join(m.root, "no-clap"), "--clap-extra", "",
    "--descriptor-dir", join(m.root, "d"),
    "--state-file", join(m.root, "state.json"), "--settle-s", "0", "--no-distributed"]);
  const args = parseSyncArgs(sp.argv);
  if (!args.ok) throw new Error(args.error);
  const r = resolveSyncSettings(new Map(), args.args, {}, m.root, undefined, undefined, sp.run);
  if (!r.ok) throw new Error(r.error);
  return r.settings;
}

describe("the LV2 bundle the sync keys a plugin by is the one lilv loads (#199)", () => {
  it("with lilv's answer the complement is the plugin, its linked binary tracked; without it, the first bundle found", () => {
    const m = machine();
    const lilv = discoverSyncItems({ lv2Dirs: [m.a, m.b], clapDirs: [] }, takesComplement(m));
    expect(lilv.items).toEqual([expect.objectContaining({ key: `lv2:${URI}`, root: m.complement, binary: join(m.installed, "fx.so"), files: ["manifest.ttl", "fx.ttl", "fx.so"] })]);
    expect(discoverSyncItems({ lv2Dirs: [m.a, m.b], clapDirs: [] }).items[0]).toMatchObject({ root: m.installed });
  });

  it("a lilv that cannot answer is a note and the first bundle is taken; it is not a directory that cannot be read", () => {
    const m = machine();
    const r = discoverSyncItems({ lv2Dirs: [m.a, m.b], clapDirs: [] }, () => ({ problem: "no lilv" }));
    expect(r.problems).toEqual([]);
    expect(r.notes).toEqual(["lilv could not resolve the LV2 plugins (no lilv); each is keyed by the first bundle found"]);
    expect(r.items[0]).toMatchObject({ root: m.installed });
  });

  it("the same binary under another bundle keeps the record with the new bundle; other bytes do not", () => {
    const m = machine();
    const [old] = discoverSyncItems({ lv2Dirs: [m.a], clapDirs: [] }).items;
    const entry = { format: "lv2" as const, root: old!.root, files: digestFiles(old!.root, old!.files)!, qualifiedAt: "2026-10-30T00:00:00.000Z", seconds: 1, plugins: [{ uri: URI, outcome: "qualified" as const }] };
    const [now] = discoverSyncItems({ lv2Dirs: [m.a, m.b], clapDirs: [] }, takesComplement(m)).items;
    expect(sameBinaryElsewhere(now!, entry)).toMatchObject({ root: m.complement, plugins: entry.plugins });
    writeFileSync(join(m.installed, "fx.so"), "other bytes");
    expect(sameBinaryElsewhere(now!, entry)).toBeUndefined();
  });

  it("a run over a qualified plugin whose complement appeared measures nothing and moves the record to the complement", async () => {
    const m = machine();
    const [old] = discoverSyncItems({ lv2Dirs: [m.a], clapDirs: [] }).items;
    const state: SyncState = {
      schema: SYNC_STATE_SCHEMA,
      entries: { [`lv2:${URI}`]: { format: "lv2", root: old!.root, files: digestFiles(old!.root, old!.files)!, qualifiedAt: "2026-10-30T00:00:00.000Z", seconds: 1, plugins: [{ uri: URI, outcome: "qualified" }] } },
    };
    writeFileSync(join(m.root, "state.json"), JSON.stringify(state));
    const lines: string[] = [];
    const summary = await runSync(settingsOf(m), { qualificationStore: store(), env: {}, lv2Resolve: takesComplement(m), log: (l) => lines.push(l) });
    expect(summary).toMatchObject({ qualified: 0, unmeasured: 0, skipped: 1 });
    expect(lines.some((l) => l.startsWith(`lv2:${URI}: loaded from ${m.complement} now`))).toBe(true);
    const after = JSON.parse(readFileSync(join(m.root, "state.json"), "utf8")) as SyncState;
    expect(after.entries[`lv2:${URI}`]).toMatchObject({ root: m.complement, plugins: [{ uri: URI, outcome: "qualified" }] });
  });

  it("a moved entry is asked what one that did not move is: it stands with its record, and is queued and measured when that is lost or never took a figure (#137)", async () => {
    const m = machine();
    const [old] = discoverSyncItems({ lv2Dirs: [m.a], clapDirs: [] }).items;
    // the record of the binary's bytes, under the key the fixture writes it with
    const stored = storedFixture(join(m.installed, "fx.so"));
    const record = { sha256: stored.sha256, format: "clap" as const, uri: stored.uri, offer: stored.offer, hostClass: stored.host_class };
    const state: SyncState = {
      schema: SYNC_STATE_SCHEMA,
      entries: { [`lv2:${URI}`]: { format: "lv2", root: old!.root, files: digestFiles(old!.root, old!.files)!, qualifiedAt: "2026-10-30T00:00:00.000Z", seconds: 1, plugins: [{ uri: URI, outcome: "qualified", record }] } },
    };
    const settings = settingsOf(m);
    // what the queue says of the plugin, and what a run then does with it
    const asked = async (held?: typeof stored.record) => {
      writeFileSync(join(m.root, "state.json"), JSON.stringify(state));
      const qualificationStore = new QualificationStore("user", { run: fakeStore().run });
      if (held !== undefined) qualificationStore.put(record, held);
      const options = { env: {}, lv2Resolve: takesComplement(m), qualificationStore };
      const queued = requalifyQueue(settings, options).queued.map((q) => [q.reason, q.detail]);
      const lines: string[] = [];
      const summary = await runSync(settings, { ...options, log: (l) => lines.push(l) });
      return { queued, skipped: summary?.skipped, measured: lines.filter((l) => l.endsWith("measured again")) };
    };
    expect(await asked(stored.record)).toEqual({ queued: [], skipped: 1, measured: [] });
    expect(await asked()).toEqual({ queued: [["unmeasured-here", `left unmeasured here last run (${RECORD_LOST})`]], skipped: 0, measured: [expect.stringContaining(RECORD_LOST)] });
    const { measurements } = stored.record;
    const latency = { unmeasuredReason: "not-attempted", code: HOSTING_CODE.latencyUnmeasured };
    const noLatency = { ...measurements, grid: measurements.grid.map((p) => ({ ...p, latency })), unmeasured: (measurements.unmeasured ?? []).filter((u) => u.dimension !== "latency") };
    const owed = expect.stringContaining("never took the latency figure");
    expect(await asked({ ...stored.record, measurements: noLatency })).toEqual({ queued: [["rules-newer", owed]], skipped: 0, measured: [owed] });
  });
});

describe("an LV2 plugin's descriptor that was not written", () => {
  it("is each one a pass names, all of a pass that failed, and what a pass did not try stays as it was", () => {
    const refusal = "descriptor refused: urn:a: contract.file.invalid: a word";
    // urn:a's line is not that of urn:a:b, whose uri begins with it
    expect([...lv2DescriptorProblems(["urn:a", "urn:a:b"], 0, undefined, `${refusal}\n`)]).toEqual([["urn:a", refusal]]);
    expect([...lv2DescriptorProblems(["urn:a", "urn:b"], 1, undefined, `${refusal}\n`).keys()]).toEqual(["urn:a", "urn:b"]);
    const plugin = (uri: string, descriptorProblem?: string) => ({ uri, outcome: "qualified" as const, ...(descriptorProblem === undefined ? {} : { descriptorProblem }) });
    const entry = { format: "lv2" as const, root: "/a", files: [], qualifiedAt: "2026-10-30T00:00:00.000Z", seconds: 1, plugins: [plugin("urn:a"), plugin("urn:b", "was"), plugin("urn:c", "was")] };
    const after = withDescriptorProblems(entry, (p) => p.uri !== "urn:c", (p) => (p.uri === "urn:a" ? "why" : undefined));
    expect(after.plugins).toEqual([plugin("urn:a", "why"), plugin("urn:b"), plugin("urn:c", "was")]);
    expect(after.plugins.map(owesDescriptor)).toEqual([true, false, true]);
  });

  it("is said and owed to the next run, though the pass ended well for the others, until a run writes it", async () => {
    const m = machine();
    const [item] = discoverSyncItems({ lv2Dirs: [m.a], clapDirs: [] }).items;
    const plugin = { uri: URI, outcome: "qualified" as const, descriptorProblem: "descriptor refused: the run before" };
    const state: SyncState = {
      schema: SYNC_STATE_SCHEMA,
      entries: { [`lv2:${URI}`]: { format: "lv2", root: item!.root, files: digestFiles(item!.root, item!.files)!, qualifiedAt: "2026-10-30T00:00:00.000Z", seconds: 1, plugins: [plugin] } },
    };
    writeFileSync(join(m.root, "state.json"), JSON.stringify(state));
    // scan.py's place: it names its uris in `asked`, and says what `says` holds, with the exit status it holds
    const bin = join(m.root, "bin"), asked = join(m.root, "asked");
    mkdirSync(bin);
    const scanSays = (stderr: string, status: number) => {
      writeFileSync(join(bin, "python3"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(asked)}\necho ${JSON.stringify(stderr)} >&2\nexit ${String(status)}\n`);
      chmodSync(join(bin, "python3"), 0o755);
    };
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    try {
      const run = async () => {
        writeFileSync(asked, "");
        const lines: string[] = [];
        const summary = await runSync(settingsOf(m), { qualificationStore: store(), env: { PATH: process.env["PATH"] }, lv2Resolve: () => [{ uri: URI, bundle: m.installed, binary: join(m.installed, "fx.so") }], log: (l) => lines.push(l) });
        const [p] = (JSON.parse(readFileSync(join(m.root, "state.json"), "utf8")) as SyncState).entries[`lv2:${URI}`]!.plugins;
        return { problem: p!.descriptorProblem, owed: summary?.descriptorsOwed, skipped: summary?.skipped, asked: readFileSync(asked, "utf8").includes(URI), lines };
      };
      const refusal = `descriptor refused: ${URI}: contract.file.invalid: a word it does not hold`;
      scanSays(refusal, 0);
      const refused = await run();
      expect(refused).toMatchObject({ problem: refusal, owed: 1, skipped: 1, asked: true });
      expect(refused.lines).toContain(refusal);
      scanSays("killed", 137);
      expect(await run()).toMatchObject({ problem: expect.stringContaining("exit 137"), owed: 1, asked: true });
      scanSays("wrote 1 descriptors", 0);
      expect(await run()).toMatchObject({ problem: undefined, owed: undefined, asked: true });
      expect(await run()).toMatchObject({ problem: undefined, owed: undefined, skipped: 1, asked: false });
    } finally {
      process.env["PATH"] = path;
    }
  });
});

describe("a stored record names the files its plugin is loaded from (#136)", () => {
  const FILES = ["fx.so", "fx.ttl", "manifest.ttl"];
  type Listed = Pick<FileDigest, "path" | "sha256" | "scheme">;
  /** What a list of files says: each path with its digest and the scheme it is taken by. */
  const listed = (files: readonly Listed[]) => files.map((f) => [f.path, f.sha256, f.scheme ?? "file/1"]);
  const pinFilesOf = (bundle: string): Listed[] => digestFiles(bundle, FILES)!.map(({ path, sha256, scheme }) => ({ path, sha256, ...(scheme === undefined ? {} : { scheme }) }));

  /**
   * A plugin qualified in the installed bundle: its entry, its pin and its record, both of `files`, in a store whose writer
   * refuses while `writer.refuses` says so; and a sync with lilv and plugin-hostd both taking `bundle`.
   */
  function qualified(m: ReturnType<typeof machine>, files: Listed[] = pinFilesOf(m.installed)) {
    const writer = { refuses: false };
    const held = fakeStore({ refusePut: () => (writer.refuses ? { code: "refused-here", path: "binary.files", word: "x" } : undefined) });
    const { sha256 } = files.find((f) => f.path === "fx.so")!;
    const stored = storedFixture(join(m.installed, "fx.so"));
    const record: ShadowKey = { sha256, format: "lv2", uri: URI, offer: stored.offer, hostClass: stored.host_class };
    new QualificationStore("user", { run: held.run }).put(record, { ...stored.record, plugin: { ...stored.record.plugin, format: "lv2", id: URI }, binary: { ...stored.record.binary, sha256, files } });
    const pin = { uri: URI, integrity: { files, layout: { scheme: "omx-layout/1", sha256: "0".repeat(64) } }, verdict: "in-process" } as unknown as PinEntry;
    const stateFile = join(m.root, "state.json");
    const write = (root: string, pinned: Listed[]) =>
      writeFileSync(stateFile, JSON.stringify({ schema: SYNC_STATE_SCHEMA, entries: { [`lv2:${URI}`]: { format: "lv2", root, files: pinned, qualifiedAt: "2026-12-25T00:00:00.000Z", seconds: 1,
        plugins: [{ uri: URI, outcome: "qualified", record, pin: { ...pin, integrity: { ...pin.integrity, files: pinned } } }] } } }));
    write(m.installed, files);
    const sync = async (bundle: string, more: { refreshOnly?: boolean } = {}) => {
      const lines: string[] = [];
      const before = held.calls.filter((c) => c.startsWith("write put")).length;
      const summary = await runSync(settingsOf(m), {
        ...more, env: {}, log: (l) => lines.push(l), qualificationStore: new QualificationStore("user", { run: held.run }),
        lv2Resolve: () => [{ uri: URI, bundle, binary: join(m.installed, "fx.so") }],
        pinFilesRun: () => ({ status: 0, stdout: `root ${bundle}\n${FILES.map((f) => `file ${f}\n`).join("")}`, stderr: "" }),
      });
      const plugin = (JSON.parse(readFileSync(stateFile, "utf8")) as SyncState).entries[`lv2:${URI}`]!.plugins[0]!;
      return {
        summary, plugin, puts: held.calls.filter((c) => c.startsWith("write put")).length - before,
        followed: lines.filter((l) => l === `${URI}: its stored record names the files it is loaded from now; nothing measured`).length,
        // the record the state names, as plugin-hostd reads it from the store
        files: listed([...held.user(), ...held.base].find((u) => u.sha256 === plugin.record!.sha256)!.record.binary.files),
      };
    };
    return { writer, held, record, write, sync };
  }

  it("the run that moves a plugin to a replacing bundle, and the one that moves it back, put its record with that bundle's files and measure nothing", async () => {
    const m = machine();
    const q = qualified(m);
    const here = listed(pinFilesOf(m.installed)), there = listed(pinFilesOf(m.complement));
    expect(there).not.toEqual(here);
    expect(await q.sync(m.installed)).toMatchObject({ puts: 0, files: here });
    const moved = await q.sync(m.complement);
    expect(moved).toMatchObject({ summary: { qualified: 0, unmeasured: 0, skipped: 1 }, puts: 1, followed: 1, files: there, plugin: { outcome: "qualified", record: q.record } });
    expect(listed(moved.plugin.pin!.integrity.files!)).toEqual(there);
    expect(await q.sync(m.complement)).toMatchObject({ puts: 0, followed: 0, files: there });
    rmSync(m.complement, { recursive: true });
    expect(await q.sync(m.installed)).toMatchObject({ summary: { qualified: 0, unmeasured: 0, skipped: 1 }, puts: 1, followed: 1, files: here });
    expect(q.held.user()).toHaveLength(1);
  });

  it("a record an earlier version left behind follows its pin in any run, --refresh-pins too; one the writer refuses is named, and asked for again by the next run", async () => {
    const m = machine();
    const here = listed(pinFilesOf(m.installed)), there = pinFilesOf(m.complement);
    for (const more of [{}, { refreshOnly: true }]) {
      const q = qualified(m);
      q.write(m.complement, there);
      q.writer.refuses = true;
      const refused = await q.sync(m.complement, more);
      expect(refused).toMatchObject({ puts: 1, followed: 0, files: here });
      if (more.refreshOnly !== true) expect(refused.summary?.refusedRecords).toHaveLength(1);
      q.writer.refuses = false;
      expect(await q.sync(m.complement, more)).toMatchObject({ puts: 1, followed: 1, files: listed(there), plugin: { record: q.record } });
    }
  });

  it("a record of a whole file's digest follows under the ELF binary's new key, and the old row stays, in later runs too", async (ctx) => {
    needsPinDigest(ctx);
    const m = machine(elf("the binary's code", "its debug lines"));
    const whole = wholeDigestsUnder(m.installed, FILES)!;
    const q = qualified(m, FILES.map((path) => ({ path, sha256: whole.get(path)! })));
    const there = listed(pinFilesOf(m.complement));
    expect(there[0]![2]).toBe("elf-load/1");
    const moved = await q.sync(m.complement);
    expect(moved).toMatchObject({ summary: { migrated: 1, skipped: 1 }, followed: 1, files: there, plugin: { record: { ...q.record, sha256: there[0]![1] } } });
    expect(moved.plugin.record!.sha256).not.toBe(q.record.sha256);
    expect(await q.sync(m.complement)).toMatchObject({ puts: 0, files: there });
    expect(q.held.user().map((u) => u.sha256).sort()).toEqual([q.record.sha256, there[0]![1]].sort());
  });

  it("a record the store holds under the ELF binary's new key stands when it is measured no earlier, a shipped one or this machine's own; over an older one, or one of other files, the machine's is put", async (ctx) => {
    needsPinDigest(ctx);
    const later = "2027-01-01T00:00:00.000Z", earlier = "2020-01-01T00:00:00.000Z";
    for (const [layer, measuredAt, puts, bundle] of [["base", later, 0, "complement"], ["user", later, 0, "complement"], ["base", undefined, 0, "complement"], ["base", earlier, 1, "complement"], ["base", later, 1, "installed"]] as const) {
      const m = machine(elf("the binary's code", "its debug lines"));
      const whole = wholeDigestsUnder(m.installed, FILES)!;
      const q = qualified(m, FILES.map((path) => ({ path, sha256: whole.get(path)! })));
      const files = pinFilesOf(m.complement), { sha256 } = files.find((f) => f.path === "fx.so")!;
      const own = q.held.user()[0]!;
      const other = { ...own.record, ...(measuredAt === undefined ? {} : { measuredAt }), binary: { ...own.record.binary, sha256, files: pinFilesOf(m[bundle]) } };
      const now = { ...q.record, sha256 };
      if (layer === "base") q.held.base.push({ ...own, layer, sha256, record: other });
      else new QualificationStore("user", { run: q.held.run }).put(now, other);
      const moved = await q.sync(m.complement);
      expect(moved, `${layer} ${String(measuredAt)} ${bundle}`).toMatchObject({ summary: { qualified: 0, skipped: 1 }, puts, files: listed(files), plugin: { record: now } });
      // what the store answers under the key from now on, the user layer over the base
      const answers = new QualificationStore("user", { run: q.held.run }).recordsOf(now).map((r) => r.record.measuredAt);
      expect(answers, `${layer} ${String(measuredAt)} ${bundle}`).toEqual([puts === 0 ? other.measuredAt : own.record.measuredAt]);
      expect(await q.sync(m.complement)).toMatchObject({ puts: 0, files: listed(files) });
    }
  });

  it("a shipped record is never copied: with none of this machine's under the key, a pin of other files puts nothing", async () => {
    const m = machine();
    const q = qualified(m);
    const own = q.held.user()[0]!;
    q.held.base.push({ ...own, layer: "base" });
    new QualificationStore("user", { run: q.held.run }).delete(q.record);
    const moved = await q.sync(m.complement);
    expect(moved).toMatchObject({ puts: 0, followed: 0, files: listed(pinFilesOf(m.installed)), plugin: { record: q.record } });
    expect(q.held.user()).toEqual([]);
  });

  it("a record of other bytes than the pin's binary is left as it is, whichever of the two the file on disk is", (ctx) => {
    needsPinDigest(ctx);
    const other = (files: Listed[]) => files.map((f) => (f.path === "fx.so" ? { ...f, sha256: "b".repeat(64) } : f));
    for (const bytes of ["the binary's bytes", elf("the binary's code")]) {
      const m = machine(bytes);
      const whole = wholeDigestsUnder(m.installed, FILES)!;
      const recorded = FILES.map((path) => ({ path, sha256: whole.get(path)! })), pinned = pinFilesOf(m.complement);
      for (const [record, pin] of [[recorded, other(pinned)], [other(recorded), pinned]] as const) {
        const q = qualified(m, record);
        q.write(m.complement, pin);
        const state = JSON.parse(readFileSync(join(m.root, "state.json"), "utf8")) as SyncState;
        const lines: string[] = [];
        const before = JSON.stringify(q.held.user());
        expect(recordsFollowPins({ store: new QualificationStore("user", { run: q.held.run }), log: (l) => lines.push(l) }, state)).toBe(state);
        expect([JSON.stringify(q.held.user()), lines]).toEqual([before, []]);
      }
    }
    expect(() => recordsFollowPins({ store: store(), log: () => undefined }, { schema: SYNC_STATE_SCHEMA } as unknown as SyncState)).toThrow("a state of entries");
  });
});

const lilvPython = spawnSync("python3", ["-c", "import lilv"]).status === 0;

describe.skipIf(!lilvPython)("lilv itself, through tools/lv2_resolve.py", () => {
  it("takes the complement (micro 5 over 4) whichever directory comes first, and names the installed binary", () => {
    const m = machine();
    for (const dirs of [[m.a, m.b], [m.b, m.a]]) {
      const r = LILV_RESOLVE(dirs);
      expect(r).toEqual([{ uri: URI, bundle: m.complement, binary: join(m.installed, "fx.so") }]);
    }
  });
});
