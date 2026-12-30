// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * `--fill-versions` (plugin-qualification#155): a CLAP record with no version gets the one its own bytes state, from an
 * installed file or a stored descriptor, and every other record stays as it was, its version not known.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { clapMachine, settingsOfMachine, type ClapMachine } from "./clap-machine.support.js";
import { clapVersionReader, fillVersions } from "./fill-versions.js";
import { CLAP_SCAN_TOOL_ENV } from "./qualify-declarations.js";
import { OMX_CLAP_HOST_PROFILE } from "./host-profiles.js";
import { judgeFiles } from "./judge-cli.js";
import { fixtureJson } from "./probe-output-fixtures.js";
import { readProbeOutput, sha256Hex } from "./probe-output.js";
import { QualificationStore, shadowKeyOf, type StoredRecord } from "./qualification-store.js";
import { parseSyncArgs, runSync, summaryLine, type SyncSummary } from "./qualify-sync.js";
import { fakeStore, type FakeStore } from "./store-fake.support.js";

const scratch = mkdtempSync(join(tmpdir(), "fill-versions-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ID = "org.example.one";
const OTHER = "f".repeat(64);

/** The digest of the machine's `.clap`, which is no ELF file: all its bytes. */
const digestOf = (m: ClapMachine): string => sha256Hex(readFileSync(join(m.clap, "multi.clap")));

/** A machine whose plugin states `version`, and a store with a record of it as the sync wrote them before: with no version. */
async function before(version = "2.1.0") {
  let refusing = false;
  const m = clapMachine(scratch, [ID], version);
  const fake = fakeStore({ refusePut: () => (refusing ? { code: "word-unknown", path: "testedVersion", word: "x" } : undefined) });
  const store = new QualificationStore("user", { run: fake.run });
  await runSync(settingsOfMachine(m), { qualificationStore: store, env: m.env, log: () => {} });
  const { testedVersion: _none, ...record } = fake.user()[0]!.record;
  store.put(shadowKeyOf(fake.user()[0]!), record);
  rmSync(settingsOfMachine(m).descriptorDir, { recursive: true, force: true });
  expect(fake.user()[0]!.record).not.toHaveProperty("testedVersion");
  return { m, fake, old: fake.user()[0]!, refuse: () => { refusing = true; } };
}

/** A stored descriptor, named as the descriptor writer names it. */
function storedDescriptor(m: ClapMachine, id: string, version: string, sha256: string, format = "clap"): void {
  const dir = settingsOfMachine(m).descriptorDir;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}@${version}-${sha256.slice(0, 12)}.json`), JSON.stringify({ plugin: { format, id, version } }));
}

async function fill(m: ClapMachine, fake: FakeStore): Promise<{ summary: SyncSummary; said: string }> {
  const lines: string[] = [];
  const summary = await runSync(settingsOfMachine(m), { qualificationStore: new QualificationStore("user", { run: fake.run }), env: m.env, log: (l) => lines.push(l), fillVersions: true });
  return { summary: summary!, said: lines.join("\n") };
}

describe("--fill-versions", () => {
  it("fills the version an installed file of the record's bytes states, and changes nothing else of the record", async () => {
    const { m, fake, old } = await before();
    const { summary, said } = await fill(m, fake);
    expect(summary.fillVersions, said).toEqual({ filled: 1, known: 0, unknown: 0, refused: 0 });
    expect(fake.user()).toEqual([{ ...old, record: { ...old.record, testedVersion: "2.1.0" } }]);
    expect(summaryLine(summary)).toContain("versions filled 1, known 0, not known 0, refused 0");
    // a second run has nothing to fill, and writes nothing
    const puts = fake.calls.length;
    expect((await fill(m, fake)).summary.fillVersions).toEqual({ filled: 0, known: 1, unknown: 0, refused: 0 });
    expect(fake.calls.slice(puts).filter((c) => c.startsWith("write "))).toEqual([]);
  });

  it("leaves the version not known, and names the record, when the installed file is another build", async () => {
    const { m, fake, old } = await before();
    appendFileSync(join(m.clap, "multi.clap"), "rebuilt");
    const { summary, said } = await fill(m, fake);
    expect(summary.fillVersions).toEqual({ filled: 0, known: 0, unknown: 1, refused: 0 });
    expect(said).toMatch(/version: org\.example\.one .*not known/);
    expect(fake.user()).toEqual([old]);
  });

  it("takes no version from a file that changes while it is scanned", async () => {
    const { m, fake } = await before();
    const file = join(m.clap, "multi.clap");
    const scanner = join(m.clap, "..", "changing-scanner");
    writeFileSync(scanner, `#!/bin/sh\necho rebuilt >> ${JSON.stringify(file)}\nexec ${JSON.stringify(m.env["OMX_CLAP_QUALIFY"])} "$@"\n`, { mode: 0o755 });
    const { summary, said } = await fill({ ...m, env: { ...m.env, OMX_CLAP_QUALIFY: scanner } }, fake);
    expect(summary.fillVersions).toMatchObject({ filled: 0, unknown: 1 });
    expect(said).toContain("changed while it was scanned");
  });

  it("leaves it not known when the plugin of those bytes states none", async () => {
    const { m, fake } = await before("");
    expect((await fill(m, fake)).summary.fillVersions).toEqual({ filled: 0, known: 0, unknown: 1, refused: 0 });
  });

  it("takes a stored descriptor of the same bytes when the file is gone", async () => {
    const { m, fake } = await before();
    storedDescriptor(m, ID, "3.0", digestOf(m));
    rmSync(join(m.clap, "multi.clap"));
    expect((await fill(m, fake)).summary.fillVersions).toMatchObject({ filled: 1, unknown: 0 });
    expect(fake.user()[0]!.record.testedVersion).toBe("3.0");
  });

  it.each([
    ["of other bytes", (m: ClapMachine) => storedDescriptor(m, ID, "3.0", OTHER)],
    ["of another plugin of the file", (m: ClapMachine) => storedDescriptor(m, "org.example.two", "3.0", digestOf(m))],
    ["of another format", (m: ClapMachine) => storedDescriptor(m, ID, "3.0", digestOf(m), "lv2")],
    ["that are two and state two versions", (m: ClapMachine) => { storedDescriptor(m, ID, "3.0", digestOf(m)); storedDescriptor(m, ID, "3.1", digestOf(m)); }],
  ])("takes no version from descriptors %s", async (_what, put) => {
    const { m, fake } = await before();
    put(m);
    rmSync(join(m.clap, "multi.clap"));
    expect((await fill(m, fake)).summary.fillVersions).toMatchObject({ filled: 0, unknown: 1 });
    expect(fake.user()[0]!.record).not.toHaveProperty("testedVersion");
  });

  it("goes on past a record the writer refuses, which stands as it was", async () => {
    const { m, fake, old, refuse } = await before();
    refuse();
    const { summary } = await fill(m, fake);
    expect(summary.fillVersions).toEqual({ filled: 0, known: 0, unknown: 0, refused: 1 });
    expect(summary.refusedRecords).toHaveLength(1);
    expect(fake.user()).toEqual([old]);
  });

  it("refuses the records of the base, before it writes any", () => {
    const put = (): string | undefined => { throw new Error("written"); };
    const base = { layer: "base", format: "clap", sha256: OTHER, uri: ID, record: {} } as unknown as StoredRecord;
    expect(() => fillVersions({ records: [base], clapFiles: [], descriptorDir: scratch, env: {}, budgetS: 1, log: () => {}, put })).toThrow(/user layer/);
  });

  it.each(["--rejudge", "--force", "--queue", "--memory-only", "--refresh-pins"])("does not go with %s", (flag) => {
    expect(parseSyncArgs(["--fill-versions", flag]).ok).toBe(false);
  });
});

describe("the version in the records of plugin-qualify and of judge", () => {
  /** What a probe says of the machine's plugin, with no version, measured from the bytes there now. */
  const outputOf = (m: ClapMachine, edit: (doc: Record<string, any>) => void = () => undefined): string => {
    const doc = fixtureJson("success-msi");
    const sha256 = digestOf(m);
    const path = join(m.clap, "multi.clap");
    const { version: _version, ...plugin } = doc["plugin"];
    doc["plugin"] = { ...plugin, id: ID };
    doc["binary"] = { ...doc["binary"], path, sha256, files: [{ path: "multi.clap", sha256 }] };
    edit(doc);
    return JSON.stringify(doc);
  };
  const parsed = (text: string) => {
    const r = readProbeOutput(text);
    if (!r.ok) throw new Error(`${r.code}: ${r.problem}`);
    return r.output;
  };
  const read = (m: ClapMachine, text: string, lines: string[] = []) => clapVersionReader(m.env, (l) => void lines.push(l))(parsed(text));

  it("clapVersionReader: the exact text the measured file states, zeros too", () => {
    for (const version of ["2.1.0", "0.0", " 3 beta"]) {
      const m = clapMachine(scratch, [ID], version);
      expect(read(m, outputOf(m))).toBe(version);
    }
    expect(() => clapVersionReader({}, undefined as never)).toThrow(TypeError);
  });

  it("clapVersionReader: not known for a plugin that states none, a file of other bytes, gone, or without the plugin, and an LV2 one", () => {
    const none = clapMachine(scratch, [ID], "");
    expect(read(none, outputOf(none))).toBeUndefined();
    const m = clapMachine(scratch, [ID], "2.1.0");
    const measured = outputOf(m);
    expect(read(m, outputOf(m, (d) => { d["plugin"].id = "org.example.absent"; }))).toBeUndefined();
    expect(read(m, outputOf(m, (d) => { d["plugin"].format = "lv2"; }))).toBeUndefined();
    appendFileSync(join(m.clap, "multi.clap"), "rebuilt");
    expect(read(m, measured)).toBeUndefined();
    rmSync(join(m.clap, "multi.clap"));
    expect(read(m, measured)).toBeUndefined();
  });

  it("clapVersionReader: a scan that fails is said once, and leaves the version not known", () => {
    const m = clapMachine(scratch, [ID], "2.1.0");
    const lines: string[] = [];
    const reader = clapVersionReader({ ...m.env, OMX_CLAP_QUALIFY: "/bin/false" }, (l) => void lines.push(l));
    const output = parsed(outputOf(m));
    expect([reader(output), reader(output)]).toEqual([undefined, undefined]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no version read");
  });

  it("judge puts it in the record, and leaves it out when it is not known; a version the output states stands", () => {
    const m = clapMachine(scratch, [ID], "2.1.0");
    const file = join(m.clap, "..", "run.probe.json");
    const judged = (text: string) => {
      writeFileSync(file, text);
      const fake = fakeStore();
      const r = judgeFiles([file], { profiles: [OMX_CLAP_HOST_PROFILE], store: new QualificationStore("user", { run: fake.run }), hostClass: "x86-64", statedVersion: clapVersionReader(m.env, () => undefined) });
      expect(r.failures).toEqual([]);
      return fake.user()[0]!.record;
    };
    const measured = outputOf(m);
    expect(judged(measured).testedVersion).toBe("2.1.0");
    expect(judged(outputOf(m, (d) => { d["plugin"].version = "9"; })).testedVersion).toBe("9");
    appendFileSync(join(m.clap, "multi.clap"), "rebuilt");
    expect(judged(measured)).not.toHaveProperty("testedVersion");
  });

  it.each([["2.1.0", "2.1.0"], ["", undefined]])("plugin-qualify writes a stated version '%s' as %s, in the file and on its output", (stated, written) => {
    const m = clapMachine(scratch, [ID], stated);
    const out = join(m.clap, "..", "records");
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "bin", "plugin-qualify.mjs"), join(m.clap, "multi.clap"), "--host-profile", "omx-clap-host", "--out", out, "--format", "json"], { encoding: "utf8", env: { ...m.env, [CLAP_SCAN_TOOL_ENV]: m.env["OMX_CLAP_QUALIFY"] } });
    const records = JSON.parse(r.stdout) as { testedVersion?: string }[];
    expect([...new Set(records.map((x) => x.testedVersion))], r.stderr).toEqual([written]);
    const file = readdirSync(out).find((f) => f.endsWith(".qualification.json"))!;
    expect((JSON.parse(readFileSync(join(out, file), "utf8")) as { testedVersion?: string }).testedVersion).toBe(written);
  });
});
