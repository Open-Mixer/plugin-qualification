// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A shipped record measured later than the machine's own of the same key and files is taken again (#138). A plugin recorded
 * as it is was never asked about: a records package upgraded with a newer measurement reached only the plugins the state did
 * not hold. The sync now lists the shipped records of its cell once a run and compares the dates; the later one is taken as
 * any shipped record is, and nothing is measured. The machine's own record stands when it is the later one.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FIXTURE_CLAP_ID, storedFixture, writeFakeClap } from "./distributed-records.support.js";
import { clapAddress, clapAddressParts } from "./hosting-suitability.js";
import { splitPathFlags } from "./hostd-search-path.support.js";
import type { QualificationRecord } from "./qualification-record.js";
import { QualificationStore, StoreError, keyId, shadowKeyOf, type StoredRecord } from "./qualification-store.js";
import { MEASURED_UNDER_LOAD, parseSyncArgs, recordStands, requalifyQueue, resolveSyncSettings, runSync, summaryLine, type SyncState, type SyncSummary } from "./qualify-sync.js";
import { fakeStore, type FakeStore } from "./store-fake.support.js";

const scratch = mkdtempSync(join(tmpdir(), "newer-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const [EARLY, LATE] = ["2026-12-01T00:00:00.000Z", "2026-12-20T00:00:00.000Z"];
const SECOND_ID = "org.example.hall";

/** The fixture record of the `.clap`, measured at `at`, of the plugin `id`; `set` names the shipped set. */
const dated = (clap: string, at: string, more: { id?: string; set?: string; edit?: (r: any) => void } = {}): StoredRecord => {
  const s = JSON.parse(JSON.stringify(storedFixture(clap))) as any;
  s.record.measuredAt = at;
  if (more.id !== undefined) s.uri = s.record.plugin.id = more.id;
  if (more.set !== undefined) s.set = more.set;
  more.edit?.(s.record);
  return s as StoredRecord;
};

/** A machine with one `.clap`, its settings, and what a run and the queue say of it; plugin-hostd names that one file. */
function machine(name: string, flags: readonly string[] = []) {
  const root = join(scratch, name);
  const clap = writeFakeClapAt(join(root, "clap", "plate.clap"));
  mkdirSync(join(root, "lv2"), { recursive: true });
  const stateFile = join(root, "state", "sync.json");
  const settingsWith = (more: readonly string[]) => {
    const sp = splitPathFlags(["--clap-path", join(root, "clap"), "--lv2-path", join(root, "lv2"), "--lv2-extra", "", "--descriptor-dir", join(root, "state", "descriptors"),
      "--state-file", stateFile, "--budget-s", "5", "--host-class", "test-class", ...more]);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, {}, root, undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    return r.settings;
  };
  const settings = settingsWith(flags);
  const pinFilesRun = (uri: string) => {
    const path = clapAddressParts(uri)!.path;
    return { status: 0, stdout: `root ${dirname(path)}\nfile ${basename(path)}\n`, stderr: "" };
  };
  const state = (): SyncState => JSON.parse(readFileSync(stateFile, "utf8")) as SyncState;
  return {
    clap, state,
    uri: (id: string = FIXTURE_CLAP_ID) => clapAddress(clap, id),
    entry: () => Object.values(state().entries)[0]!,
    edit: (change: (e: any) => void) => {
      const s = state();
      Object.values(s.entries).forEach(change);
      writeFileSync(stateFile, JSON.stringify(s));
    },
    /** One run, over a view of the store of its own, as a process has. */
    sync: async (fake: FakeStore, more: { force?: boolean; flags?: readonly string[] } = {}) => {
      const lines: string[] = [];
      const from = fake.calls.length;
      const summary = await runSync(more.flags === undefined ? settings : settingsWith(more.flags), { force: more.force === true, env: {}, log: (l) => lines.push(l), qualificationStore: new QualificationStore("user", { run: fake.run }), pinFilesRun });
      if (summary === undefined) throw new Error("the run held no lock");
      return { summary, lines, calls: fake.calls.slice(from), measured: summary.qualified + summary.refused + summary.crashed + summary.hung + summary.unmeasured };
    },
    queue: (fake: FakeStore) => requalifyQueue(settings, { env: {}, qualificationStore: new QualificationStore("user", { run: fake.run }), pinFilesRun }),
  };
}
const writeFakeClapAt = (path: string): string => {
  writeFakeClap(path);
  return path;
};

/** A machine that holds the record of `early`, taken from a set of then, and a base the test then upgrades. */
async function recorded(name: string, options: { ids?: readonly string[]; at?: string; flags?: readonly string[]; refusePut?: (r: QualificationRecord) => boolean } = {}) {
  const m = machine(name, options.flags);
  const refusing = { now: false };
  const fake = fakeStore({
    base: (options.ids ?? [FIXTURE_CLAP_ID]).map((id) => dated(m.clap, options.at ?? EARLY, { id, set: "first" })),
    refusePut: (r) => (refusing.now && options.refusePut?.(r) !== false ? { code: "word-unknown", path: "rules", word: "x" } : undefined),
  });
  expect((await m.sync(fake)).summary.distributed).toBe((options.ids ?? [FIXTURE_CLAP_ID]).length);
  /** The records package upgraded: these records in the place of what the base held of the same plugins. */
  const upgrade = (...records: StoredRecord[]) => {
    const now = fake.base.filter((b) => !records.some((r) => keyId(shadowKeyOf(r)) === keyId(shadowKeyOf(b))));
    fake.base.splice(0, fake.base.length, ...now, ...records);
  };
  return { m, fake, refusing, upgrade, dates: () => Object.fromEntries(fake.user().map((u) => [u.uri, u.record.measuredAt])) };
}

describe("a shipped record measured later than the machine's own (#138)", () => {
  it("is taken again by the next run, named and counted, nothing is measured, and the run after skips it", async () => {
    const { m, fake, upgrade, dates } = await recorded("later");
    upgrade(dated(m.clap, LATE, { set: "second" }));
    const run = await m.sync(fake);
    expect(run.lines).toContain(`stored: ${m.uri()}: taken again (second), measured later than this machine's record`);
    expect([run.summary.distributed, run.summary.takenAgain, run.summary.skipped, run.measured]).toEqual([1, 1, 0, 0]);
    expect(summaryLine(run.summary)).toMatch(/, distributed 1, taken again 1, /);
    expect(dates()).toEqual({ [FIXTURE_CLAP_ID]: LATE });
    expect(m.entry()).toMatchObject({ distributed: "second", plugins: [{ uri: m.uri(), pin: { uri: m.uri() } }] });
    const after = await m.sync(fake);
    expect([after.summary.distributed, after.summary.takenAgain, after.summary.skipped, after.measured]).toEqual([0, undefined, 1, 0]);
  });

  it("does not replace the machine's own record when that is the later one, or of the same date", async () => {
    for (const [name, at] of [["own-later", EARLY], ["same-date", LATE]] as const) {
      const { m, fake, upgrade, dates } = await recorded(name, { at: LATE });
      upgrade(dated(m.clap, at, { set: "second" }));
      const run = await m.sync(fake);
      expect([name, run.summary.distributed, run.summary.skipped, run.measured, dates()[FIXTURE_CLAP_ID]]).toEqual([name, 0, 1, 0, LATE]);
      expect(run.calls.filter((c) => c.startsWith("write "))).toEqual([]);
    }
  });

  it("is left alone when it names other files: they were not the ones measured", async () => {
    const { m, fake, upgrade, dates } = await recorded("other-files");
    upgrade(dated(m.clap, LATE, { set: "second", edit: (r) => r.binary.files.push({ path: "plate.res", sha256: "e".repeat(64) }) }));
    const run = await m.sync(fake);
    expect([run.summary.distributed, run.summary.skipped, run.measured, dates()[FIXTURE_CLAP_ID]]).toEqual([0, 1, 0, EARLY]);
    expect(run.lines.filter((l) => l.includes("measured later"))).toEqual([]);
  });

  it("is not looked for under --no-distributed, and --force measures as it did", async () => {
    const { m, fake, upgrade, dates } = await recorded("off");
    upgrade(dated(m.clap, LATE, { set: "second" }));
    const off = await m.sync(fake, { flags: ["--no-distributed"] });
    expect([off.summary.distributed, off.summary.skipped, off.measured, dates()[FIXTURE_CLAP_ID]]).toEqual([0, 1, 0, EARLY]);
    expect(off.calls.filter((c) => c.includes("--layer base"))).toEqual([]);
    expect([(await m.sync(fake, { force: true })).summary.distributed]).toEqual([0]);
  });

  it("replaces its own plugin of a .clap, and the other one stays as it is", async () => {
    const { m, fake, upgrade, dates } = await recorded("two-plugins", { ids: [FIXTURE_CLAP_ID, SECOND_ID] });
    const before = m.entry();
    upgrade(dated(m.clap, LATE, { set: "second" }));
    const run = await m.sync(fake);
    expect([run.summary.distributed, run.summary.takenAgain, run.summary.skipped, run.measured]).toEqual([1, 1, 1, 0]);
    expect(dates()).toEqual({ [FIXTURE_CLAP_ID]: LATE, [SECOND_ID]: EARLY });
    expect(m.entry().plugins.map((p) => p.uri)).toEqual(before.plugins.map((p) => p.uri));
    expect(m.entry().plugins.find((p) => p.uri === m.uri(SECOND_ID))).toEqual(before.plugins.find((p) => p.uri === m.uri(SECOND_ID)));
    expect(m.entry().distributed).toBe(before.distributed);
  });

  it("answers from the base when the writer refuses its copy: the older record no longer hides it, and the next run asks nothing of it", async () => {
    const { m, fake, refusing, upgrade } = await recorded("refused");
    upgrade(dated(m.clap, LATE, { set: "second" }));
    refusing.now = true;
    const run = await m.sync(fake);
    expect([run.summary.distributed, run.measured, run.summary.refusedRecords?.length]).toEqual([1, 0, 1]);
    expect(fake.user()).toEqual([]);
    expect(new QualificationStore("user", { run: fake.run }).scopeRecords().map((r) => [r.layer, r.record.measuredAt])).toEqual([["base", LATE]]);
    const after = await m.sync(fake);
    expect([after.summary.skipped, after.summary.distributed, after.measured, after.summary.refusedRecords]).toEqual([1, 0, 0, undefined]);
  });

  /** The store as `fake` is, but a write of `verb` answered as the sqlite tool does under a lock held by another process. */
  const locked = (fake: ReturnType<typeof fakeStore>, verbs: readonly string[]) => ({
    ...fake,
    run: ((tool, args, input, env) => (tool === "write" && verbs.includes(args[0]!) ? { status: 1, stdout: "", stderr: `plugin-qualification-db-write ${args[0]}: sqlite3.OperationalError: database is locked\n` } : fake.run(tool, args, input, env))) as typeof fake.run,
  });

  it("goes on when the older record cannot be taken out: the lock is named, the record stays", async () => {
    const { m, fake, refusing, upgrade, dates } = await recorded("delete-locked");
    upgrade(dated(m.clap, LATE, { set: "second" }));
    refusing.now = true;
    const run = await m.sync(locked(fake, ["delete"]));
    expect(run.lines.some((l) => /could not be taken out \(refused\).*database is locked.*the run goes on/.test(l))).toBe(true);
    expect([run.measured, dates()[FIXTURE_CLAP_ID]]).toEqual([0, EARLY]);
  });

  it("keeps the older record when the put failed for another reason than a refusal of the record", async () => {
    const { m, fake, upgrade, dates } = await recorded("put-locked");
    upgrade(dated(m.clap, LATE, { set: "second" }));
    const run = await m.sync(locked(fake, ["put"]));
    expect(run.calls.filter((c) => c.startsWith("write delete"))).toEqual([]);
    expect([run.measured, dates()[FIXTURE_CLAP_ID]]).toEqual([0, EARLY]);
  });

  it("that this machine cannot use leaves the entry as it stands: nothing is measured, and the run says so once", async () => {
    const { m, fake, upgrade, dates } = await recorded("unusable", { ids: [FIXTURE_CLAP_ID, SECOND_ID] });
    const before = m.state();
    const unusable = (r: any) => { r.run = { id: "r", steps: [{ step: "scan", result: "ok" }] }; };
    upgrade(dated(m.clap, LATE, { set: "second", edit: unusable }), dated(m.clap, LATE, { id: SECOND_ID, set: "second", edit: unusable }));
    const run = await m.sync(fake);
    expect([run.summary.distributed, run.summary.skipped, run.measured]).toEqual([0, 2, 0]);
    expect(run.lines.filter((l) => l.includes("measured later"))).toEqual([expect.stringMatching(/^2 shipped records measured later .*rules-newer/)]);
    expect(m.state()).toEqual(before);
    expect(dates()).toEqual({ [FIXTURE_CLAP_ID]: EARLY, [SECOND_ID]: EARLY });
  });

  it("is taken in the place of a measurement the entry owes", async () => {
    const { m, fake, upgrade, dates } = await recorded("owes");
    m.edit((e) => { e.runCondition = MEASURED_UNDER_LOAD; });
    upgrade(dated(m.clap, LATE, { set: "second" }));
    expect(m.queue(fake).queued).toEqual([]);
    const run = await m.sync(fake);
    expect([run.summary.distributed, run.measured, dates()[FIXTURE_CLAP_ID]]).toEqual([1, 0, LATE]);
    expect(m.entry().runCondition).toBeUndefined();
  });

  it("is named by --queue as taken again and not queued; the queue writes nothing", async () => {
    const { m, fake, upgrade } = await recorded("queue");
    expect(m.queue(fake).lines).toEqual([]);
    upgrade(dated(m.clap, LATE, { set: "second" }));
    const from = fake.calls.length;
    const q = m.queue(fake);
    expect([q.queued, q.lines.filter((l) => l.includes("taken again"))]).toEqual([[], [`stored: ${m.uri()}: taken again by the next run (second), measured later than this machine's record`]]);
    expect(fake.calls.slice(from).filter((c) => c.startsWith("write "))).toEqual([]);
  });

  it("costs a run one listing of the shipped records at the machine's cell, and none when it holds no record of its own", async () => {
    const { m, fake } = await recorded("one-listing", { ids: [FIXTURE_CLAP_ID, SECOND_ID] });
    writeFakeClap(join(dirname(m.clap), "hall.clap"), "another file\n");
    const listed = (calls: readonly string[]) => calls.filter((c) => /--records/.test(c) && /--layer base/.test(c));
    expect(listed((await m.sync(fake)).calls)).toEqual([expect.stringMatching(/--host-class test-class --rate \d+ --quantum \d+$/)]);
    const bare = machine("no-own-record");
    expect(listed((await bare.sync(fakeStore({ base: [dated(bare.clap, LATE)] }))).calls)).toEqual([]);
  });
});

describe("recordStands", () => {
  const of = (measuredAt: string, files = [{ path: "a.so", sha256: "1".repeat(64) }]) => ({ measuredAt, binary: { files } }) as unknown as QualificationRecord;
  it("says which of two records of the same files stands, the held one unless the other was measured later, and nothing of other files", () => {
    expect([recordStands(of(EARLY), of(LATE)), recordStands(of(LATE), of(EARLY)), recordStands(of(LATE), of(LATE))]).toEqual([false, true, true]);
    expect(recordStands(of(EARLY), of("no date"))).toBe(true);
    // a file with no scheme states file/1, as the store exports it
    expect(recordStands(of(EARLY), of(LATE, [{ path: "a.so", sha256: "1".repeat(64), scheme: "file/1" } as never]))).toBe(false);
    for (const other of [{ path: "b.so", sha256: "1".repeat(64) }, { path: "a.so", sha256: "2".repeat(64) }, { path: "a.so", sha256: "1".repeat(64), scheme: "elf-load/1" }])
      expect(recordStands(of(EARLY), of(LATE, [other as never]))).toBeUndefined();
  });
  it("refuses a record with no list of files", () => {
    expect(() => recordStands({} as never, of(LATE))).toThrow(TypeError);
  });
});

describe("a summary and a question to the store", () => {
  it("refuse what is none of theirs", () => {
    expect(() => summaryLine({} as SyncSummary)).toThrow(TypeError);
    const line = { ...storedFixture(writeFakeClapAt(join(scratch, "layer", "plate.clap"))) } as unknown as { record: QualificationRecord };
    const user = JSON.stringify({ layer: "user", set: null, sha256: "a", format: "clap", uri: "u", offer: "none", host_class: "c", rate: 48000, quantum: 128, files: line.record.binary.files, verdicts: [] });
    const store = new QualificationStore("user", { run: () => ({ status: 0, stdout: `${user}\n`, stderr: "" }) });
    expect(() => store.results({ format: "clap", hostClass: "c", layer: "base" })).toThrow(StoreError);
    expect(() => store.results({ format: "", hostClass: "c" })).toThrow(TypeError);
  });
});

describe("QualificationStore.shippedAt", () => {
  const CELL = { rate: 48000, quantum: 128 };
  it("lists the base's records at one cell by key, once a view, whatever the user layer holds", () => {
    const clap = writeFakeClapAt(join(scratch, "shipped", "plate.clap"));
    const fake = fakeStore({ base: [{ ...dated(clap, LATE, { set: "s" }), claims: [CELL] } as StoredRecord, { ...dated(clap, LATE, { id: SECOND_ID, set: "s" }), claims: [{ rate: 96000, quantum: 128 }] } as StoredRecord] });
    const store = new QualificationStore("user", { run: fake.run });
    const own = dated(clap, EARLY);
    store.put(shadowKeyOf(own), own.record);
    const shipped = store.shippedAt("test-class", CELL);
    expect([...shipped.values()].map((r) => [r.layer, r.uri, r.set, r.record.measuredAt])).toEqual([["base", FIXTURE_CLAP_ID, "s", LATE]]);
    expect(shipped.has(keyId(shadowKeyOf(own)))).toBe(true);
    expect(store.shippedAt("test-class", CELL)).toBe(shipped);
    expect([...store.shippedAt("test-class", { rate: 96000, quantum: 128 }).values()].map((r) => r.uri)).toEqual([SECOND_ID]);
    expect(fake.calls.filter((c) => c.includes("--layer base"))).toHaveLength(2);
  });
  it("refuses a cell that is none, and a key the reader gives twice", () => {
    const clap = writeFakeClapAt(join(scratch, "shipped-twice", "plate.clap"));
    const line = `${JSON.stringify({ ...dated(clap, LATE), set: "s" })}\n`;
    const store = new QualificationStore("user", { run: () => ({ status: 0, stdout: line + line, stderr: "" }) });
    expect(() => store.shippedAt("test-class", { rate: 0, quantum: 128 })).toThrow(TypeError);
    expect(() => store.shippedAt("test-class", CELL)).toThrow(StoreError);
  });
});
