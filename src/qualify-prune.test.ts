// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * What the sync removes and what it leaves. A plugin that is gone leaves nothing (#168): its pin, qualification record and
 * descriptor are removed, and what belongs to a plugin still there (or to no plugin of the sync's) stays. A plugin whose file
 * changed keeps the record of its earlier bytes until the store holds one measured on the new ones, whatever kept a run from
 * bringing it: a qualification is measured data, and it stays until a rerun replaces it. The real run is what is driven, over a
 * machine whose scanner, probe runner, JACK server and store are stand-ins.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import {
  SYNC_STATE_SCHEMA,
  digestFiles,
  discoverSyncItems,
  fileSha256,
  parseSyncArgs,
  pruneStale,
  resolveSyncSettings,
  runSync,
  type FileDigest,
  type SyncState,
} from "./qualify-sync.js";
import { statePinsText } from "./sync-pins.support.js";
import { searchPathOf, splitPathFlags } from "./hostd-search-path.support.js";
import { QualificationStore, keyId, type ShadowKey, type StoreRun } from "./qualification-store.js";
import { fakeStore, type FakeStore } from "./store-fake.support.js";
import { clapAddress, clapKey } from "./hosting-suitability.js";
import type { AdmissionRuns } from "./host-admission.js";
import { DESCRIBE_STAND_IN } from "./describe-stand-in.support.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "qualify-prune-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const GONE = "urn:test:gone";
const KEPT = "urn:plugin-qualify:fixture:lv2-rt-safe";
const safe = (uri: string): string => uri.replace(/[^A-Za-z0-9._-]/g, "_");
const stem = (uri: string, sha: string): string => `${safe(uri)}@1.0-${sha.repeat(12)}`;
/** A record as the unit tests of the prune need it: the key's parts and a verdict that was measured; the stand-in does not check it. */
const recordOf = (uri: string, sha: string, format = "lv2") => ({ plugin: { format, id: uri }, binary: { sha256: sha.repeat(64), path: "x", files: [] }, tiers: { offeredOn: [] }, measurements: { grid: [] }, verdicts: [{ host: "omx-clap-host", measured: true, rating: "suitable" }] }) as never;
const keyOf = (uri: string, sha: string, offer = "default", format = "lv2"): ShadowKey => ({ sha256: sha.repeat(64), format, uri, offer, hostClass: "x86-64" });
const store = (fake: FakeStore): QualificationStore => new QualificationStore("user", { run: fake.run });
/** A machine whose state remembers a plugin that is gone (GONE) and one that is still installed (KEPT); their records are in the store. */
function machine(extraLv2Dir?: string) {
  const root = mkdtempSync(join(scratch, "m-"));
  const lv2 = join(root, "lv2");
  const bundle = join(lv2, "rt-safe.lv2");
  cpSync(join(PKG, "native", "fixtures", "rt-safe.lv2"), bundle, { recursive: true });
  writeFileSync(join(bundle, "gain.so"), "binary");
  const d = join(root, "descriptors");
  mkdirSync(d);
  const fake = fakeStore({ validate: false });
  const records = store(fake);
  const files: Record<string, string> = {};
  const keys: Record<string, ShadowKey> = {};
  for (const [uri, sha] of [[GONE, "b"], [KEPT, "a"]] as const) {
    files[uri] = stem(uri, sha);
    keys[uri] = keyOf(uri, sha);
    records.put(keys[uri], recordOf(uri, sha));
    writeFileSync(join(d, `${stem(uri, sha)}.json`), "{}");
  }
  records.put(keyOf("by-hand", "9"), recordOf("by-hand", "9")); // a record the CLI wrote, never the sync's
  const item = discoverSyncItems({ lv2Dirs: [lv2], clapDirs: [] }).items[0]!;
  const entry = (uri: string, root_: string, fileList: readonly FileDigest[]) => ({
    format: "lv2" as const, root: root_, files: fileList, qualifiedAt: "2026-10-28T00:00:00.000Z", seconds: 0,
    plugins: [{ uri, outcome: "qualified" as const, record: keys[uri]! }],
  });
  const state: SyncState = {
    schema: SYNC_STATE_SCHEMA,
    // the uninstalled bundle lived in a directory the run scans (#247: a run drops only what it looked for)
    entries: { [`lv2:${GONE}`]: entry(GONE, join(lv2, "gone.lv2"), []), [item.key]: entry(KEPT, item.root, digestFiles(item.root, item.files)!) },
  };
  writeFileSync(join(root, "state.json"), JSON.stringify(state));
  const run = async (lv2Dirs: string) => {
    const sp = splitPathFlags(["--lv2-path", lv2Dirs, "--lv2-extra", "", "--clap-path", join(root, "no-clap"), "--clap-extra", "",
      "--descriptor-dir", d, "--state-file", join(root, "state.json"), "--host-class", "x86-64"]);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, {}, root, undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    const log: string[] = [];
    const summary = await runSync(r.settings, { qualificationStore: store(fake), log: (l) => log.push(l), env: { ...process.env } });
    return { summary, log };
  };
  const held = () => fake.user().map((u) => `${u.uri} ${u.sha256.slice(0, 1)}`).sort();
  return { root, lv2, d, files, keys, fake, held, run };
}

describe("a run over a machine whose plugin was uninstalled", () => {
  it("removes its record and descriptor, keeps what is still there, and its state pins it no more", async () => {
    // plugin-hostd reads the pins from the store: the record's delete is what unpins it there, and nothing is sent
    const m = machine();
    const r = await m.run(m.lv2);
    expect(r.summary).toMatchObject({ qualified: 0, skipped: 1 });
    expect(m.held()).toEqual([`by-hand 9`, `${KEPT} a`].sort());
    expect(m.fake.calls.filter((c) => c.startsWith("write delete"))).toEqual([`write delete --scope user --sha256 ${"b".repeat(64)} --format lv2 --uri ${GONE} --offer default --host-class x86-64`]);
    expect(readdirSync(m.d)).toEqual([`${m.files[KEPT]}.json`]);
    expect(statePinsText(join(m.root, "state.json"))).not.toContain(GONE);
    expect(existsSync(join(m.root, "qualified.pins"))).toBe(false);
  });

  it("keeps the records of another host class: no run of this machine could make them again", async () => {
    const m = machine();
    const records = store(m.fake);
    const theirs = { ...m.keys[GONE]!, hostClass: "rpi5" };
    records.put(theirs, recordOf(GONE, "b")); // as `judge --host-class rpi5` does with what another machine measured
    records.put({ ...m.keys[GONE]!, offer: "custom" }, recordOf(GONE, "b"));
    const { log } = await m.run(m.lv2);
    expect(m.fake.user().filter((r) => r.uri === GONE).map((r) => `${r.offer} ${r.host_class}`), log.join("\n")).toEqual(["default rpi5"]);
  });

  it("removes nothing when a bundle could not be read: a half-written one is no uninstall", async () => {
    const m = machine();
    mkdirSync(join(m.lv2, "broken.lv2", "manifest.ttl"), { recursive: true }); // a bundle whose manifest cannot be read
    const before = [m.held().length, readdirSync(m.d).length];
    const r = await m.run(m.lv2);
    expect(r.log.join("\n")).toContain("no record or descriptor is removed this run");
    expect([m.held().length, readdirSync(m.d).length]).toEqual(before);
    expect(existsSync(join(m.d, `${m.files[GONE]}.json`))).toBe(true);
  });
});

describe("pruneStale", () => {
  const entry = (record: ShadowKey, uri = "u", format: "lv2" | "clap" = "lv2") => ({ format, root: "/r", files: [], qualifiedAt: "", seconds: 0, plugins: [{ uri, outcome: "qualified" as const, record }] });

  it("keeps a record another plugin of the state still names, and removes the ones of a binary that changed", () => {
    const m = machine();
    const gone = m.keys[GONE]!;
    const before: SyncState = { schema: SYNC_STATE_SCHEMA, entries: { a: entry(gone), b: entry(gone) } };
    const records = store(m.fake);
    // two copies of one binary share a record: one copy removed, the other still names it
    expect(pruneStale({ descriptorDir: m.d, hostClass: "x86-64" }, records, before, { schema: SYNC_STATE_SCHEMA, entries: { a: before.entries["a"]! } })).toEqual([]);
    expect(m.held()).toContain(`${GONE} b`);
    // the binary changed (a new hash) and the store holds its new record: the old key's record and descriptor go
    records.put(keyOf(GONE, "d"), recordOf(GONE, "d"));
    const upgraded: SyncState = { schema: SYNC_STATE_SCHEMA, entries: { a: entry(keyOf(GONE, "d")), b: entry(keyOf(GONE, "d")) } };
    const removed = pruneStale({ descriptorDir: m.d, hostClass: "x86-64" }, records, before, upgraded).map((f) => f.replace(m.root, ""));
    expect(removed.sort()).toEqual([`/descriptors/${m.files[GONE]}.json`, `${GONE} (default, ${"b".repeat(12)})`].sort());
    expect(m.held()).not.toContain(`${GONE} b`);
  });

  // #177: a CLAP record is keyed by the plugin's id and the binary's hash, while its descriptor carries the declared version
  const CLAP_ID = "org.freemixer.plugin-qualify.fixture.rt-safe";

  it("removes a CLAP plugin's descriptor by id and binary hash, though its stem names a different version suffix than the record's key does", () => {
    const m = machine();
    const hash = "d".repeat(12);
    const descriptorStemName = `${CLAP_ID}@1-${hash}`;
    const fake = fakeStore({ validate: false });
    const records = store(fake);
    const key = keyOf(CLAP_ID, "d", "default", "clap");
    records.put(key, recordOf(CLAP_ID, "d", "clap"));
    writeFileSync(join(m.d, `${descriptorStemName}.json`), "{}");
    const removed = pruneStale({ descriptorDir: m.d, hostClass: "x86-64" }, records, { schema: SYNC_STATE_SCHEMA, entries: { c: entry(key, clapKey(CLAP_ID), "clap") } }, { schema: SYNC_STATE_SCHEMA, entries: {} }).map((f) => f.replace(m.root, ""));
    expect(removed.sort()).toEqual([`/descriptors/${descriptorStemName}.json`, `${CLAP_ID} (default, ${hash})`].sort());
    expect(fake.user()).toEqual([]);
  });

  it("keeps both tiers' records and the descriptor of the installed bytes, whichever of the two the state names", () => {
    const m = machine();
    const hash = "e".repeat(12);
    const keptStem = `${CLAP_ID}@1-${hash}`;
    const fake = fakeStore({ validate: false });
    const records = store(fake);
    const one = keyOf(CLAP_ID, "e", "default", "clap");
    const other = keyOf(CLAP_ID, "e", "custom", "clap");
    for (const k of [one, other]) records.put(k, recordOf(CLAP_ID, "e", "clap"));
    writeFileSync(join(m.d, `${keptStem}.json`), "{}");
    const removed = pruneStale({ descriptorDir: m.d, hostClass: "x86-64" }, records, { schema: SYNC_STATE_SCHEMA, entries: { c: entry(one, "u", "clap") } }, { schema: SYNC_STATE_SCHEMA, entries: { c: entry(other, "u", "clap") } });
    expect(removed).toEqual([]);
    expect(existsSync(join(m.d, `${keptStem}.json`))).toBe(true);
    expect(fake.user().map((u) => u.offer)).toEqual(["default", "custom"]);
  });

  it("takes the record of earlier bytes away tier by tier, and only when every installed copy has its new one", () => {
    const fake = fakeStore({ validate: false });
    const records = store(fake);
    const held = () => fake.user().map((u) => `${u.sha256.slice(0, 1)} ${u.offer}`).sort();
    const old = keyOf(CLAP_ID, "b", "default", "clap");
    const now = keyOf(CLAP_ID, "d", "default", "clap");
    for (const k of [old, { ...old, offer: "custom" }, now]) records.put(k, recordOf(CLAP_ID, k.sha256.slice(0, 1), "clap"));
    const waiting = { ...entry(now, "u", "clap"), plugins: [{ uri: clapAddress("/r/copy.clap", CLAP_ID), outcome: "unmeasured" as const }] };
    const prune = (before: SyncState["entries"], after: SyncState["entries"]) => pruneStale({ descriptorDir: join(scratch, "none"), hostClass: "x86-64" }, records, { schema: SYNC_STATE_SCHEMA, entries: before }, { schema: SYNC_STATE_SCHEMA, entries: after });
    // one copy is measured on its new bytes, the other brought no record
    prune({ a: entry(old, "u", "clap"), b: entry(old, "u", "clap") }, { a: entry(now, "u", "clap"), b: waiting });
    expect(held()).toEqual(["b custom", "b default", "d default"]);
    // both are: the tier that has a new record gives its old one up, the other keeps it
    prune({ a: entry(now, "u", "clap"), b: waiting }, { a: entry(now, "u", "clap"), b: entry(now, "u", "clap") });
    expect(held()).toEqual(["b custom", "d default"]);
  });
});

describe("pruneStale over records the state never named (#198)", () => {
  it("removes every record of an installed id made from other bytes, whichever tier, and keeps the installed bytes' records and other ids", () => {
    const fake = fakeStore({ validate: false });
    const records = store(fake);
    const d = mkdtempSync(join(scratch, "d-"));
    const ID = "org.openmixer.chorus";
    const put = (uri: string, sha: string, offer: string) => records.put(keyOf(uri, sha, offer, "clap"), recordOf(uri, sha, "clap"));
    put(ID, "c", "custom");
    put(ID, "c", "default");
    put(ID, "e", "custom");
    put(ID, "e", "default");
    put("org.openmixer.flanger", "1", "default");
    const state: SyncState = {
      schema: SYNC_STATE_SCHEMA,
      entries: { clap: { format: "clap", root: "/x", files: [], qualifiedAt: "2026-10-28T00:00:00.000Z", seconds: 0, plugins: [{ uri: ID, outcome: "qualified", record: keyOf(ID, "e", "custom", "clap") }] } },
    };
    pruneStale({ descriptorDir: d, hostClass: "x86-64" }, records, state, state);
    expect(fake.user().map((u) => `${u.uri} ${u.sha256.slice(0, 1)} ${u.offer}`).sort()).toEqual([`${ID} e custom`, `${ID} e default`, "org.openmixer.flanger 1 default"].sort());
    // and the base is never touched, whatever its keys
    expect(fake.calls.every((c) => !c.includes("--layer base"))).toBe(true);
  });
});

/**
 * What is wrong with the machine while the plugin's new file is measured. Nothing given: nothing is, and the run brings a record.
 * `scan`: no scanner is installed, or how the scanner says its child ended; `probe`: the runner leaves no document, or the
 * outcome of the run in it; `store`: the writer refuses the record, or says it is stored and holds nothing.
 */
interface Cause {
  readonly scan?: "absent" | "killed by signal 11" | "timed out after 35 s";
  readonly probe?: "absent" | "probe.crashed" | "probe.oom" | "probe.timeout";
  readonly store?: "refuses" | "loses";
  readonly underLoad?: true;
  readonly noJack?: true;
}

const MEASURED = JSON.parse(readFileSync(join(PKG, "fixtures", "probe-output", "success-msi.json"), "utf8"));

/** A machine with one plugin of a format, its file replaced by `install`; `sync` is the real run, with what is wrong meanwhile. */
function updatable(format: "clap" | "lv2") {
  const root = mkdtempSync(join(scratch, "u-"));
  const at = (...p: string[]): string => join(root, ...p);
  const id = format === "clap" ? "org.example.plate" : "urn:test:gate";
  const dir = format === "clap" ? at("clap") : at("lv2", "gate.lv2");
  const binary = join(dir, format === "clap" ? "plate.clap" : "gate.so");
  for (const d of [at("clap"), at("lv2"), dir]) mkdirSync(d, { recursive: true });
  if (format === "lv2") {
    writeFileSync(join(dir, "manifest.ttl"), `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n<${id}> a lv2:Plugin ; lv2:binary <gate.so> ; rdfs:seeAlso <gate.ttl> .\n`);
    writeFileSync(join(dir, "gate.ttl"), `@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n<${id}> a lv2:Plugin ; lv2:minorVersion 1 ; lv2:microVersion 1 .\n`);
  }
  const script = (name: string, body: string): string => {
    writeFileSync(at(name), `#!/bin/sh\n${body}\n`);
    chmodSync(at(name), 0o755);
    return at(name);
  };
  writeFileSync(at("rt_interpose.so"), "");
  const tools = {
    OMX_RT_INTERPOSE: at("rt_interpose.so"),
    OMX_CLAP_QUALIFY: script("clap-qualify", `cat ${JSON.stringify(at("scan.json"))}`),
    OMX_PROBE_RUNNER: script("probe-runner", `${DESCRIBE_STAND_IN}
[ -e ${JSON.stringify(at("probe.json"))} ] || { echo "cannot open the shared memory: EACCES" >&2; exit 2; }
while [ "$1" != "--out" ]; do shift; done
cp ${JSON.stringify(at("probe.json"))} "$2"`),
    PLUGIN_HOSTD: script("plugin-hostd", "exit 1"),
  };
  const files = format === "clap" ? ["plate.clap"] : ["gate.so", "gate.ttl", "manifest.ttl"];
  const fake = fakeStore();

  /** The scanner's answer and the runner's document for the file as it is now, or for what is wrong; none for no file. */
  const answers = (cause: Cause): void => {
    if (!existsSync(binary)) return;
    const sha256 = fileSha256(binary);
    const listed = { id, name: id, vendor: "v", version: "1", description: "d", url: "u", features: ["audio-effect"], params: [], audio_ports: { inputs: [], outputs: [] }, note_ports: { inputs: 0, outputs: 0 }, latency: 0 };
    writeFileSync(at("scan.json"), JSON.stringify({ scanner: "clap-qualify", version: "0.1.0", files: [{ path: binary, sha256, ...(cause.scan === undefined ? { plugins: [listed] } : { error: cause.scan }) }] }));
    rmSync(at("probe.json"), { force: true });
    if (cause.probe === "absent") return;
    const ended = cause.probe ?? "probe.ok";
    const whole = ended === "probe.ok";
    writeFileSync(at("probe.json"), JSON.stringify({
      ...MEASURED,
      run: { ...MEASURED.run, outcome: ended, complete: whole },
      plugin: { ...MEASURED.plugin, format, id },
      binary: { ...MEASURED.binary, path: binary, sha256, files: [{ path: basename(binary), sha256 }] },
      steps: whole ? MEASURED.steps : [{ step: "hash", outcome: "probe.ok", elapsedMs: 4 }, { step: "instantiate", outcome: "probe.ok", elapsedMs: 31 }, { step: "lifecycle", outcome: ended, elapsedMs: 4000 }],
      grid: whole ? [MEASURED.grid[0]] : [{ rate: 48000, quantum: 128, outcome: ended }],
    }));
  };

  const sync = async (cause: Cause = {}, force = false) => {
    answers(cause);
    const sp = splitPathFlags(["--config", "/dev/null", "--clap-path", at("clap"), "--clap-extra", "", "--lv2-path", at("lv2"), "--lv2-extra", "",
      "--descriptor-dir", at("descriptors"), "--state-file", at("state.json"), "--budget-s", "4", "--settle-s", "0", "--grid", "48000/128", "--host-class", "x86-64"]);
    const args = parseSyncArgs(sp.argv);
    if (!args.ok) throw new Error(args.error);
    const r = resolveSyncSettings(new Map(), args.args, {}, root, undefined, undefined, sp.run);
    if (!r.ok) throw new Error(r.error);
    const writer: StoreRun = (tool, a, input) => {
      if (tool === "write" && a[0] === "put" && cause.store === "loses") return { status: 0, stdout: "", stderr: "" };
      if (tool === "write" && a[0] === "put" && cause.store === "refuses") return { status: 1, stdout: "", stderr: "plugin-qualification-db-write: put: field-absent: record: crash" };
      return fake.run(tool, a, input);
    };
    const add = () => ({ installed: true, steps: cause.noJack === true ? [{ cmd: "add" as const, resp: -201 }] : [{ cmd: "add" as const, resp: 0 }, { cmd: "remove" as const, resp: 0 }] });
    const admissions = { adapter: add, modHost: add, jalv: () => ({ installed: false, hosted: false }) as never } satisfies AdmissionRuns;
    const log: string[] = [];
    const summary = await runSync(r.settings, {
      log: (l) => log.push(l), force, ...(cause.underLoad === true ? { underLoad: true } : {}),
      env: { ...process.env, ...tools, ...(cause.scan === "absent" ? { OMX_CLAP_QUALIFY: at("no-scanner") } : {}) },
      qualificationStore: new QualificationStore("user", { run: writer }),
      admissions, precondition: () => (cause.noJack === true ? "no server" : "jack2=default"),
      lv2Resolve: () => (format === "lv2" && existsSync(binary) ? [{ uri: id, bundle: dir, binary }] : []),
      pinFilesRun: () => ({ status: 0, stdout: `root ${dir}\n${files.map((f) => `file ${f}\n`).join("")}`, stderr: "" }),
    });
    return { summary, said: log.join("\n") };
  };

  return {
    id, sync,
    /** The plugin's file replaced; the first digits of its digest. */
    install: (bytes: string): string => {
      writeFileSync(binary, bytes);
      return fileSha256(binary).slice(0, 12);
    },
    uninstall: () => rmSync(format === "clap" ? binary : dir, { recursive: true }),
    /** The user layer, a line a record: its plugin, the first digits of its bytes' digest, and a digest of the record word for word. */
    records: () => fake.user().map((r) => `${r.uri} ${r.sha256.slice(0, 12)} ${createHash("sha256").update(JSON.stringify(r.record)).digest("hex").slice(0, 12)}`),
    descriptors: () => readdirSync(at("descriptors")),
  };
}

describe("a plugin whose file changed: the record of its earlier bytes goes only when the new one is stored", () => {
  it.each<[string, "clap" | "lv2", Cause]>([
    ["no scanner is installed", "clap", { scan: "absent" }],
    ["the scan of the file crashes", "clap", { scan: "killed by signal 11" }],
    ["the scan of the file takes too long", "clap", { scan: "timed out after 35 s" }],
    ["the probe runner leaves no document", "clap", { probe: "absent" }],
    ["the plugin crashes", "clap", { probe: "probe.crashed" }],
    ["the plugin eats the memory it is given", "clap", { probe: "probe.oom" }],
    ["the plugin's time is over", "clap", { probe: "probe.timeout" }],
    ["the store refuses the record", "clap", { store: "refuses" }],
    ["the store says the record is stored and holds none", "clap", { store: "loses" }],
    ["the engine plays meanwhile", "clap", { underLoad: true }],
    ["no JACK server answers", "lv2", { noJack: true }],
  ])("%s: it stays, run after run, and the run that brings the new one takes it away", async (_what, format, cause) => {
    const m = updatable(format);
    const old = m.install("the earlier bytes");
    const measured = await m.sync();
    const [kept] = m.records();
    expect(kept, measured.said).toContain(`${m.id} ${old}`);

    const now = m.install("the new bytes");
    const first = await m.sync(cause);
    expect(first.said, "and it answers for its own bytes only").toContain(`${m.id}: binary differs`);
    expect(m.records(), first.said).toContain(kept);
    const next = await m.sync(cause);
    expect(m.records(), next.said).toContain(kept);

    const { said } = await m.sync({}, true);
    expect(m.records(), said).toEqual([expect.stringContaining(`${m.id} ${now}`)]);
  });

  it("the same bytes measured again (--force) and no record brought: their record and their descriptor stay", async () => {
    const m = updatable("lv2");
    m.install("the bytes");
    const measured = await m.sync();
    const had = [m.records(), m.descriptors()];
    expect(had.map((l) => l.length), measured.said).toEqual([1, 1]);
    const { said } = await m.sync({ noJack: true }, true);
    expect([m.records(), m.descriptors()], said).toEqual(had);
  });

  it("uninstalled after a run that brought none: every record of it goes with it", async () => {
    const m = updatable("clap");
    m.install("the earlier bytes");
    await m.sync();
    m.install("the new bytes");
    const crashed = await m.sync({ probe: "probe.crashed" });
    expect(m.records().length, crashed.said).toBe(2);
    m.uninstall();
    const { said } = await m.sync();
    expect([m.records(), m.descriptors()], said).toEqual([[], []]);
  });
});
