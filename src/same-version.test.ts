// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A plugin whose files are in no record keeps the record of the version it states (plugin-qualification#155): the sync takes it,
 * measures nothing and leaves the record as it is. A new version, or one not known, is measured and queued. The sync runs whole
 * over plain bytes against the store's stand-in; a plugin that is measured reaches the sweep, which finds nothing to run.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FIXTURE_HOST } from "./distributed-records.support.js";
import { splitPathFlags } from "./hostd-search-path.support.js";
import { shippedHostProfile } from "./host-profiles.js";
import { judgeProbeOutput } from "./probe-judge.js";
import { fixtureJson } from "./probe-output-fixtures.js";
import { readProbeOutput } from "./probe-output.js";
import { buildQualificationRecord } from "./qualification-record.js";
import { QualificationStore, type StoredRecord } from "./qualification-store.js";
import { adapterPass } from "./qualify-adapter-pass.js";
import { ISOLATED_RESULT, RUN_STEP, baseSteps, judgeIsolatedRun } from "./qualify-isolated.js";
import { memoryPass } from "./qualify-rejudge.js";
import { QUICK_NOT_MEASURED, fileSha256, isolatedPass, parseSyncArgs, pruneStale, readSyncState, requalifyQueue, resolveSyncSettings, runSync, type SyncContext } from "./qualify-sync.js";
import { LILV_VERSION, installedClapVersions, newestOfVersion, versionKnown } from "./same-version.js";
import { storeExport } from "./store-export.support.js";
import { fakeStore } from "./store-fake.support.js";

const scratch = mkdtempSync(join(tmpdir(), "same-version-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CLASS = "test-class";
const HOSTS = { "omx-clap-host": "0.4.5", "plugin-hostd": "0.6.3" };
const ID = { clap: "org.example.plate", lv2: "urn:example:gate" } as const;
type Format = keyof typeof ID;
/** What an older record says: its build (the bytes of its binary), its version, when it was measured, whether it crashed. */
interface Older { readonly id?: string; readonly build: string; readonly version?: string; readonly at?: string; readonly crashed?: boolean; readonly layer?: "user" | "base"; readonly hostClass?: string; readonly without?: "pin" | "layout" | "run alone" }

/** The record of an older build of the plugin, by the real writer and the real judge. */
function older(format: Format, o: Older): StoredRecord {
  const file = join(scratch, "build");
  writeFileSync(file, o.build);
  const sha256 = fileSha256(file);
  const path = format === "clap" ? "plate.clap" : "gate.so";
  const doc = fixtureJson("success-msi");
  const { version: _version, ...plugin } = doc["plugin"];
  doc["plugin"] = { ...plugin, format, id: o.id ?? ID[format], ...(o.version === undefined ? {} : { version: o.version }) };
  doc["binary"] = { ...doc["binary"], path, sha256, files: [{ path, sha256 }] };
  if (o.crashed === true) doc["run"] = { ...doc["run"], outcome: "probe.crashed", complete: false };
  const read = readProbeOutput(JSON.stringify(doc));
  if (!read.ok) throw new Error(`${read.code}: ${read.problem}`);
  const record = buildQualificationRecord(judgeProbeOutput(read.output, [shippedHostProfile(FIXTURE_HOST)!]), { file: "probe.json", sha256, bytes: 1 }, QUICK_NOT_MEASURED);
  // the run in the console's adapter that a record of an LV2 plugin owes
  const adapter = { host: "omx-clap-host", measured: true, admitted: true, params: {}, versions: HOSTS, measuredAt: "2026-10-31T00:00:00.000Z", cells: [48000, 96000].map((rate) => ({ rate, quantum: 128, measured: true, admitted: true, params: {} })) };
  const stored = storeExport({ ...record, run: { id: read.output.run.id, steps: [...baseSteps(record), ...(o.crashed === true && o.without !== "run alone" ? [judgeIsolatedRun({ started: true, added: false, problem: "add answered -101" })] : [])] }, ...(format === "lv2" ? { adapter } : {}), measuredAt: o.at ?? "2026-11-01T00:00:00.000Z" } as typeof record, read.output, undefined, o.hostClass ?? CLASS);
  const { layout: _layout, ...noLayout } = stored.record.binary;
  const binary = o.without === "pin" ? { ...stored.record.binary, unpinnable: "a file cannot be read" } : o.without === "layout" ? noLayout : stored.record.binary;
  const steps = [...(stored.record.run?.steps ?? []), ...(o.without === "run alone" ? [{ step: RUN_STEP.isolated, result: ISOLATED_RESULT.notRun }] : [])];
  return { ...stored, record: { ...stored.record, binary, run: { ...stored.record.run!, steps } } as typeof stored.record, layer: o.layer ?? "base" };
}

/** A machine with the plugin installed as `build`, stating `versions` by id (a plugin with none cannot be read), and the store's records. */
function machine(format: Format, versions: Readonly<Record<string, string | undefined>>, base: readonly StoredRecord[]) {
  const root = mkdtempSync(join(scratch, "m-"));
  const dir = format === "clap" ? join(root, "clap") : join(root, "lv2", "gate.lv2");
  for (const d of [join(root, "clap"), join(root, "lv2"), dir]) mkdirSync(d, { recursive: true });
  const binary = join(dir, format === "clap" ? "plate.clap" : "gate.so");
  writeFileSync(binary, "the build installed");
  if (format === "lv2") writeFileSync(join(dir, "manifest.ttl"), `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n<${ID.lv2}> a lv2:Plugin ; lv2:binary <gate.so> .\n`);
  const plugins = Object.entries(versions).map(([id, version]) => (version === undefined ? { id, name: id, error: "cannot be created" }
    : { id, name: id, vendor: "v", version, description: "d", url: "u", features: ["audio-effect"], params: [], audio_ports: { inputs: [], outputs: [] }, note_ports: { inputs: 0, outputs: 0 } }));
  writeFileSync(join(root, "scan.json"), JSON.stringify({ scanner: "clap-qualify", version: "0.1.0", files: [{ path: binary, plugins }] }));
  const scanner = join(root, "clap-qualify");
  writeFileSync(scanner, `#!/bin/sh\ncat ${JSON.stringify(join(root, "scan.json"))}\n`);
  chmodSync(scanner, 0o755);
  const sp = splitPathFlags(["--config", "/dev/null", "--clap-path", join(root, "clap"), "--clap-extra", "", "--lv2-path", join(root, "lv2"), "--lv2-extra", "",
    "--descriptor-dir", join(root, "descriptors"), "--state-file", join(root, "state.json"), "--budget-s", "5", "--settle-s", "0", "--host-class", CLASS]);
  const args = parseSyncArgs(sp.argv);
  if (!args.ok) throw new Error(args.error);
  const r = resolveSyncSettings(new Map(), args.args, {}, root, undefined, undefined, sp.run);
  if (!r.ok) throw new Error(r.error);
  const settings = r.settings;
  const fake = fakeStore({ base: base.filter((b) => b.layer === "base") });
  for (const u of base.filter((b) => b.layer === "user")) {
    const put = fake.run("write", ["put", "--offer", u.offer, "--host-class", u.host_class], JSON.stringify(u.record));
    if (put.status !== 0) throw new Error(put.stderr);
  }
  const files = format === "clap" ? ["plate.clap"] : ["gate.so", "manifest.ttl"];
  const options = (lines: string[] = []) => ({
    env: { PATH: process.env["PATH"], OMX_CLAP_QUALIFY: scanner }, log: (l: string) => void lines.push(l), qualificationStore: new QualificationStore("user", { run: fake.run }),
    lv2Resolve: () => (format === "lv2" && existsSync(binary) ? [{ uri: ID.lv2, bundle: dir, binary }] : []), lv2Version: () => versions[ID.lv2], precondition: () => "none",
    pinFilesRun: () => ({ status: 0, stdout: `root ${dirname(binary)}\n${files.map((f) => `file ${basename(f)}\n`).join("")}`, stderr: "" }),
  });
  return {
    settings, fake, binary, scanner,
    queue: () => requalifyQueue(settings, options()).queued.map((q) => q.reason),
    sync: async () => {
      const lines: string[] = [];
      const s = await runSync(settings, options(lines));
      if (s === undefined) throw new Error("the run held no lock");
      return { taken: s.distributed, skipped: s.skipped, measured: s.qualified + s.refused + s.crashed + s.hung + s.unmeasured, lines };
    },
    context: (lines: string[]): SyncContext => ({ settings, env: {}, log: (l) => void lines.push(l), store: options().qualificationStore, pinFilesRun: options().pinFilesRun, isolatedRunner: () => { throw new Error("the isolated step ran"); } }),
    entry: () => Object.values(readSyncState(settings.stateFile, () => undefined).entries)[0]!,
  };
}

const layer = (m: ReturnType<typeof machine>): string => JSON.stringify(m.fake.user());

describe.each<Format>(["clap", "lv2"])("a rebuilt %s plugin", (format) => {
  const id = ID[format];

  it.each(["base", "user"] as const)("of the version of a record of the %s layer keeps that record: not measured, not queued, the record untouched, skipped by the next run", async (where) => {
    const record = older(format, { build: "earlier", version: "1.4", layer: where });
    const m = machine(format, { [id]: "1.4" }, [record]);
    const before = layer(m);
    expect(m.queue()).toEqual([]);
    const first = await m.sync();
    expect([first.taken, first.measured]).toEqual([1, 0]);
    expect(first.lines.join("\n")).toMatch(/no record of these files; the record of the same version 1\.4 stands \(.*, measured 2026-11-01T00:00:00\.000Z\)/);
    expect(m.entry()).toMatchObject({ sameVersion: true, plugins: [{ outcome: "qualified", record: { sha256: record.sha256 } }] });
    expect(m.entry().plugins[0]).not.toHaveProperty("pin");
    expect(m.entry().files.some((f) => f.sha256 === fileSha256(m.binary))).toBe(true);
    const second = await m.sync();
    expect([second.taken, second.measured, second.skipped]).toEqual([0, 0, 1]);
    expect(m.queue()).toEqual([]);
    expect(layer(m)).toBe(before);
  });

  it.each<[string, string, Older]>([
    ["a new version", "1.5", { build: "earlier", version: "1.4" }],
    ["a version of zeros", "0.0", { build: "earlier", version: "0.0" }],
    ["no version", "", { build: "earlier", version: "1.4" }],
    ["a version its record does not say", "1.4", { build: "earlier" }],
    ["the version of a record of another class", "1.4", { build: "earlier", version: "1.4", hostClass: "another-class" }],
  ])("of %s is queued and measured", async (_what, version, record) => {
    const m = machine(format, { [id]: version }, [older(format, record)]);
    expect(m.queue()).toEqual(["no-record"]);
    const r = await m.sync();
    expect([r.taken, r.measured]).toEqual([0, 1]);
  });

  it.each([["pin", "gives no pin"], ["layout", "gives no pin"], ["run alone", "run alone was never made"]] as const)("is measured when the record of its version measured last has no %s, which plugin-hostd could not use", async (without, why) => {
    const usable = older(format, { build: "earlier", version: "1.4" });
    const m = machine(format, { [id]: "1.4" }, [usable, older(format, { build: "later", version: "1.4", at: "2026-12-01T00:00:00.000Z", without })]);
    expect(m.queue()).toEqual(["no-record"]);
    const r = await m.sync();
    expect([r.taken, r.measured]).toEqual([0, 1]);
    expect(r.lines.join("\n")).toContain(why);
  });

  it("keeps a crash whose run alone was never made: the crash refuses the plugin by itself", async () => {
    const crash = older(format, { build: "earlier", version: "1.4", crashed: true, without: "run alone" });
    expect(crash.record.verdicts.find((v) => v.host === FIXTURE_HOST)).toMatchObject({ rating: "unsuitable", measured: true });
    expect(crash.record.run!.steps.filter((s) => s.step === RUN_STEP.isolated).map((s) => s.result)).toEqual([ISOLATED_RESULT.notRun]);
    const m = machine(format, { [id]: "1.4" }, [crash]);
    expect(m.queue()).toEqual([]);
    const r = await m.sync();
    expect([r.taken, r.measured]).toEqual([1, 0]);
    expect(m.entry().plugins[0]!.outcome).toBe("crashed");
  });

  it("takes the crash measured last, whatever the older records of the version say, and the good run after a crash", async () => {
    const good = (at: string) => older(format, { build: "good", version: "1.4", at });
    const crash = (at: string) => older(format, { build: "bad", version: "1.4", at, crashed: true });
    const [early, late] = ["2026-11-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"];
    const other = older(format, { build: "new", version: "1.5", at: "2026-12-20T00:00:00.000Z" });
    for (const [records, outcome] of [[[good(early), crash(late), other], "crashed"], [[good(late), crash(early), other], "qualified"], [[good(late), crash(late)], "crashed"]] as const) {
      const m = machine(format, { [id]: "1.4" }, records);
      expect((await m.sync()).taken).toBe(1);
      expect(m.entry().plugins[0]!.outcome).toBe(outcome);
    }
  });

  it("is measured by no later pass into the older record, and takes no other record away", async () => {
    const records = [older(format, { build: "earlier", version: "1.4", layer: "user" }), older(format, { build: "before", version: "1.3", layer: "user" })];
    const m = machine(format, { [id]: "1.4" }, records);
    const before = layer(m);
    await m.sync();
    expect(layer(m)).toBe(before);
    const state = readSyncState(m.settings.stateFile, () => undefined);
    const ctx = m.context([]);
    expect(isolatedPass(ctx, state).state).toBe(state);
    const run = () => { throw new Error("the probe ran"); };
    expect(memoryPass(ctx, state, { force: true, run })).toEqual({ measured: 0, already: 0, failed: 0 });
    expect(adapterPass(ctx, state, { force: true, jackdPresent: true, jack: run, versions: (tool) => ({ status: 0, stdout: `${tool} version: ${tool.includes("omx-clap") ? HOSTS["omx-clap-host"] : HOSTS["plugin-hostd"]}\n` }) })).toMatchObject({ measured: 0, failed: 0 });
    expect(pruneStale(m.settings, ctx.store, state, state)).toEqual([]);
    expect(layer(m)).toBe(before);
  });

  it("removed takes the older record it stood on with it, and leaves the one of another class", async () => {
    const records = [older(format, { build: "earlier", version: "1.4", layer: "user" }), older(format, { build: "earlier", version: "1.4", layer: "user", hostClass: "another-class" })];
    const m = machine(format, { [id]: "1.4" }, records);
    await m.sync();
    expect(m.entry()).toMatchObject({ sameVersion: true });
    expect(m.fake.user().map((r) => r.host_class).sort()).toEqual(["another-class", CLASS]);
    rmSync(format === "clap" ? m.binary : dirname(m.binary), { recursive: true });
    await m.sync();
    expect(m.entry()).toBeUndefined();
    expect(m.fake.user().map((r) => r.host_class)).toEqual(["another-class"]);
  });
});

it.each(["pin", "layout", "run alone"] as const)("a record of the installed files with no %s is kept: it is what was measured", async (without) => {
  const m = machine("clap", { [ID.clap]: "1.4" }, [older("clap", { build: "the build installed", version: "1.4", without })]);
  expect(m.queue()).toEqual([]);
  const r = await m.sync();
  expect([r.taken, r.measured]).toEqual([1, 0]);
});

it("a crash of the version gives its files to no pin of the plugin installed, when the isolated steps are run", async () => {
  const m = machine("clap", { [ID.clap]: "1.4" }, [older("clap", { build: "earlier", version: "1.4", crashed: true, layer: "user" })]);
  await m.sync();
  const state = readSyncState(m.settings.stateFile, () => undefined);
  expect(Object.values(state.entries)[0]!.plugins[0]!.outcome).toBe("crashed");
  expect(isolatedPass(m.context([]), state)).toMatchObject({ isolated: 0, refused: 0, notRun: 0, repinned: 0 });
});

describe("a shipped record of the earlier build, measured later than this machine's", () => {
  it("does not take the place of the record the entry stands on, and gives it no pin", async () => {
    const m = machine("clap", { [ID.clap]: "1.4" }, [older("clap", { build: "earlier", version: "1.4", layer: "user" })]);
    await m.sync();
    const entry = m.entry();
    m.fake.base.push(older("clap", { build: "earlier", version: "1.4", at: "2026-12-01T00:00:00.000Z" }) as (typeof m.fake.base)[number]);
    const second = await m.sync();
    expect([second.taken, second.measured]).toEqual([0, 0]);
    expect(m.entry()).toEqual(entry);
    expect(second.lines.filter((l) => l.includes("measured later than this machine's"))).toEqual([]);
  });
});

describe("a rebuilt .clap of two plugins", () => {
  const two = "org.example.two";
  const records = [older("clap", { build: "earlier", version: "1.4" }), older("clap", { id: two, build: "earlier", version: "2.0" })];

  it("keeps the records when every plugin has one of its version", async () => {
    const m = machine("clap", { [ID.clap]: "1.4", [two]: "2.0" }, records);
    const r = await m.sync();
    expect([r.taken, r.measured]).toEqual([2, 0]);
  });

  it.each([["is of a new version", "2.1"], ["cannot be read", undefined]])("is measured when one of them %s", async (_what, version) => {
    const m = machine("clap", { [ID.clap]: "1.4", [two]: version }, records);
    const r = await m.sync();
    expect(r.taken).toBe(0);
    expect(r.measured).toBeGreaterThan(0);
  });
});

describe("the rule", () => {
  it("versionKnown: a text of more than zeros and dots", () => {
    expect(["1.4", "0.1", "2024-01", "0.0-beta"].every(versionKnown)).toBe(true);
    expect(["", "0", "0.0", "0.0.0", undefined, null, 1].some(versionKnown)).toBe(false);
  });

  it("newestOfVersion: a record with no time or no verdict for the host is passed over, and the order given decides nothing", () => {
    const a = older("clap", { build: "a", version: "1.4" });
    const b = older("clap", { build: "b", version: "1.4" });
    const undated = { ...older("clap", { build: "c", version: "1.4" }) };
    const { measuredAt: _at, ...rest } = undated.record;
    expect(newestOfVersion([a, b], "1.4", FIXTURE_HOST)).toBe(newestOfVersion([b, a], "1.4", FIXTURE_HOST));
    expect(newestOfVersion([{ ...undated, record: rest as typeof undated.record }], "1.4", FIXTURE_HOST)).toBeUndefined();
    expect(newestOfVersion([a], "1.4", "another-host")).toBeUndefined();
    expect(() => newestOfVersion([a], "0.0", FIXTURE_HOST)).toThrow(TypeError);
    expect(() => newestOfVersion([a, older("lv2", { build: "a", version: "1.4" })], "1.4", FIXTURE_HOST)).toThrow(TypeError);
  });

  it("installedClapVersions: every plugin's version, or none and why when the file cannot be scanned", () => {
    const m = machine("clap", { [ID.clap]: "1.4" }, []);
    const lines: string[] = [];
    const read = (tool: string) => installedClapVersions(m.binary, { OMX_CLAP_QUALIFY: tool }, 5, (l) => lines.push(l));
    expect([...read(m.scanner)!]).toEqual([[ID.clap, "1.4"]]);
    writeFileSync(m.scanner, "#!/bin/sh\nexit 1\n");
    expect(read(m.scanner)).toBeUndefined();
    expect(lines.join()).toContain("no version read");
    expect(() => installedClapVersions("plate.clap", {}, 5, () => undefined)).toThrow(TypeError);
  });

  it.skipIf(spawnSync("python3", ["-c", "import lilv"]).status !== 0)("LILV_VERSION: minor.micro when the bundle states both, else none", () => {
    const stated = (terms: string): string | undefined => {
      const bundle = mkdtempSync(join(scratch, "bundle-"));
      writeFileSync(join(bundle, "manifest.ttl"), `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n<${ID.lv2}> a lv2:Plugin ; lv2:binary <gate.so> ; rdfs:seeAlso <gate.ttl> .\n`);
      writeFileSync(join(bundle, "gate.ttl"), `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n<${ID.lv2}> a lv2:Plugin ${terms} .\n`);
      return LILV_VERSION(ID.lv2, bundle);
    };
    expect(stated("; lv2:minorVersion 2 ; lv2:microVersion 14")).toBe("2.14");
    expect(stated("; lv2:minorVersion 2")).toBeUndefined();
    expect(stated("; lv2:minorVersion 0 ; lv2:microVersion 0")).toBeUndefined();
    expect(stated("")).toBeUndefined();
  });
});
