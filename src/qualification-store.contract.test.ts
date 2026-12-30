// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The commands the sync calls, as the store spec documents them (section 6 and 6.1), run for real: no stand-in, no skip.
 * Each test fails with the name of what is missing until the repository that owns the commands ships it
 * (`command missing: plugin-qualification-db-write`, `unknown verb counts`), and turns green as each lands.
 *
 * Every layer written here is one of the test's own (`--root`). The sync's whole round trip (put, query, delete) is proved
 * against the stand-in of `store-fake.support.ts` in `qualification-store.test.ts`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";

import { FIXTURES, LV2_CLEAN } from "./qualify-rejudge.support.js";
import { shippedHostProfile, type HostProfile } from "./host-profiles.js";
import { judgeProbeOutput } from "./probe-judge.js";
import { buildQualificationRecord } from "./qualification-record.js";
import { readProbeOutput } from "./probe-output.js";
import { storeExport } from "./store-export.support.js";
import { prequalifierDepth, QualificationStore, SPAWNED_STORE } from "./qualification-store.js";
import { defaultProbe, runSpoolOnce } from "./qualify-spool.js";
import { LOCK_TAKEN_LINE } from "./qualify-sync.js";

const WRITE = process.env["PLUGIN_QUALIFICATION_DB_WRITE"] ?? "plugin-qualification-db-write";
const READ = process.env["PLUGIN_QUALIFICATION_DB"] ?? "plugin-qualification-db";

/**
 * The commands check words against every domain of a contract directory, not this package's one: the test setup's own
 * override of OMX_CONTRACT_PATH is not theirs. They read the installed directory, or the one STORE_CONTRACT_DIR names (a
 * run whose installed contract packages are older than the domains the store needs).
 */
const commandEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  const dir = env["STORE_CONTRACT_DIR"];
  if (dir !== undefined && dir !== "") env["OMX_CONTRACT_PATH"] = dir;
  else delete env["OMX_CONTRACT_PATH"];
  return env;
};

function run(command: string, args: string[], input?: string) {
  const r = spawnSync(command, args, { encoding: "utf8", timeout: 30_000, env: commandEnv(), ...(input === undefined ? {} : { input }) });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Error(`command missing: ${command}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A valid LV2 record as the store holds it: today's writer over a fixture probe output, judged for the profiles the domain names. */
function record() {
  const probe = readProbeOutput(readFileSync(join(FIXTURES, `${LV2_CLEAN}.probe.json`), "utf8"));
  if (!probe.ok) throw new Error(probe.problem);
  const profiles = ["omx-clap-host", "openmixer-console"].map((id) => shippedHostProfile(id)).filter((p): p is HostProfile => p !== undefined);
  const made = buildQualificationRecord(judgeProbeOutput(probe.output, profiles), { file: "x.default.probe.json", sha256: "0".repeat(64), bytes: 1 });
  const exported = storeExport(made, probe.output).record;
  // the store requires the load the probe started under, which a fixture's run may not have taken
  return { ...exported, probe: { ...exported.probe, load: exported.probe.load ?? { loadavg1: 0.5, cores: 4 } } };
}

/** The writer is told to keep its layer under a directory of the test's own (`--root`, for tests): no run here touches a user's layer. */
const root = mkdtempSync(join(tmpdir(), "store-contract-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// how the record was measured is the writer's to take with the key (the store spec, section 3.11, user_version 6)
const put = (doc: unknown) => run(WRITE, ["put", "--scope", "user", "--root", root, "--offer", "default", "--host-class", "x86-64", "--depth", prequalifierDepth(), "--under-load", "0"], JSON.stringify(doc));
const del = (r: { sha256: string; format: string; uri: string }) => run(WRITE, ["delete", "--scope", "user", "--root", root, "--sha256", r.sha256, "--format", r.format, "--uri", r.uri, "--offer", "default", "--host-class", "x86-64"]);

describe("plugin-qualification-db-write put refuses what section 3.7 says it refuses, by code, naming the path", () => {
  const cases: [string, (r: any) => void, RegExp][] = [
    ["path-absolute", (r) => { r.binary.path = "/usr/lib/lv2/x.lv2/amp.so"; }, /\/usr\/lib\/lv2\/x\.lv2\/amp\.so/],
    ["files-empty", (r) => { r.binary.files = []; }, /./],
    ["files-duplicate", (r) => { r.binary.files = [r.binary.files[0], ...r.binary.files]; }, /./],
    ["files-unordered", (r) => { r.binary.files = [...r.binary.files].reverse(); }, /./],
    ["binary-not-in-files", (r) => { r.binary.path = "elsewhere.so"; }, /elsewhere\.so/],
    ["key-not-the-binary", (r) => { r.binary.sha256 = "e".repeat(64); }, /./],
  ];
  for (const [code, break_, names] of cases) {
    it(`${code}`, () => {
      const r = record();
      break_(r);
      const out = put(r);
      expect(out.status, out.stderr).not.toBe(0);
      expect(out.stderr).toContain(code);
      expect(out.stderr).toMatch(names);
    });
  }
});

describe("plugin-qualification-db-write put and delete, in a layer of the test's own", () => {
  it("a valid record is put, put again to replace it, deleted, and a key the layer does not hold is no error", () => {
    const r = record();
    const key = { sha256: r.binary.sha256, format: r.plugin.format, uri: r.plugin.id };
    const first = put(r);
    expect(first.status, first.stderr).toBe(0);
    expect(readdirSync(root).length).toBeGreaterThan(0);
    const again = put({ ...r, measuredAt: "2030-01-01T00:00:00.000Z" });
    expect(again.status, again.stderr).toBe(0);
    const gone = del(key);
    expect(gone.status, gone.stderr).toBe(0);
    const none = del(key);
    expect(none.status, none.stderr).toBe(0);
  });

  it("a refusal writes nothing: the layer holds no record of it", () => {
    const r = JSON.parse(JSON.stringify(record())) as { binary: { path: string } };
    r.binary.path = `/usr/lib/${r.binary.path}`;
    const before = readdirSync(root).sort();
    expect(put(r).status).toBe(1);
    expect(readdirSync(root).sort()).toEqual(before);
  });
});

describe("QualificationStore.put puts through the writer the sync runs, in a layer of the test's own", () => {
  it("a valid record is put by the store's own call, then deleted", () => {
    const r = record();
    const key = { sha256: r.binary.sha256, format: r.plugin.format, uri: r.plugin.id, offer: "default", hostClass: "x86-64" };
    // the store's own argv, and the test's layer (--root) after it
    const store = new QualificationStore("user", { run: (tool, args, input) => SPAWNED_STORE(tool, tool === "write" ? [...args, "--root", root] : args, input, commandEnv()) });
    expect(() => store.put(key, r as never)).not.toThrow();
    const gone = del(key);
    expect(gone.status, gone.stderr).toBe(0);
  });
});

describe("a quick check that ends without figures is a refusal in the store, on a machine with only our packages", () => {
  // `sh -c` in the place of plugin-qualify-sync: how a check ends is the kernel's word, not a stand-in's; the rest is the runner's own (defaultProbe, defaultNoFigures)
  it.each([
    { what: "it runs past its time", ends: "sleep 60", budgetMs: 300, reason: "probe.timeout", uri: "clap:/usr/lib64/clap/fx.clap#org.example.fx", key: ["clap", "org.example.fx"] },
    { what: "its memory runs out", ends: "kill -KILL $$", budgetMs: 60_000, reason: "probe.memory-limit", uri: "clap:/usr/lib64/clap/fx.clap", key: ["clap", "clap:/usr/lib64/clap/fx.clap"] },
    { what: "it is killed", ends: "kill -SEGV $$", budgetMs: 60_000, reason: "probe.crashed", uri: "urn:example:fx", key: ["lv2", "urn:example:fx"] },
  ])("$what: the store holds $reason for the files the daemon named", async ({ ends, budgetMs, reason, uri, key }) => {
    const spoolDir = join(mkdtempSync(join(root, "spool-")), "qualify");
    const [store, bin] = [join(spoolDir, "..", "store"), join(spoolDir, "..", "bin")];
    for (const dir of [spoolDir, store, bin]) mkdirSync(dir);
    // the writer as installed, its layer in the test's directory; no directory is named, and pkg-config knows none of the -devel packages
    const installed = spawnSync("sh", ["-c", `command -v ${WRITE}`], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(bin, "plugin-qualification-db-write"), `#!/bin/sh\nexec '${installed}' "$@" --root '${store}'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    vi.stubEnv("PLUGIN_QUALIFICATION_DB_WRITE", undefined);
    vi.stubEnv("OMX_CONTRACT_PATH", undefined);
    vi.stubEnv("PKG_CONFIG_PATH", undefined);
    vi.stubEnv("PKG_CONFIG_LIBDIR", store);
    const files = [{ path: "z.ttl", sha256: "1".repeat(64) }, { path: "fx.so", sha256: "2".repeat(64) }];
    writeFileSync(join(spoolDir, "fx.request"), `uri ${uri}\n${files.map((f) => `file ${f.path} ${f.sha256}\n`).join("")}`);
    try {
      const out = await runSpoolOnce({ spoolDir, budgetMs, quick: ["sh", "-c", `echo '${LOCK_TAKEN_LINE}'; ${ends}`], scope: "user" }, { audioCpus: () => [], onlineCpus: () => cpus().map((_, i) => i), probe: defaultProbe });
      expect(out).toEqual([{ uri, refused: reason }]);
    } finally {
      vi.unstubAllEnvs();
    }
    const db = new DatabaseSync(join(store, "qualification.sqlite"), { readOnly: true });
    try {
      expect(db.prepare("SELECT format, uri, host, reason, path, sha256 FROM no_figures JOIN no_figures_file USING (nf_id) ORDER BY ord").all().map((r) => Object.values(r)))
        .toEqual([files[1]!, files[0]!].map((f) => [...key, "omx-clap-host", reason, f.path, f.sha256]));
    } finally {
      db.close();
    }
  });
});

describe("every optional field the writer maps is put, not refused as unmapped", () => {
  it("a record with the line, the rules, a cell's latency in ms, the plugin's name, the pool figures and a history block", () => {
    const r = JSON.parse(JSON.stringify(record())) as Record<string, any>;
    r.latencyLineMs = 5;
    r.rules = "plugin-qualify-rules/1.0";
    r.plugin.name = "Amp";
    r.measurements.grid[0].latencyMs = 0.04;
    r.run.steps = [{ step: "isolated", result: "isolated", pool: { allocationsOn: 0, locksOn: 0, syscallsOn: 0, tasksOnHelpers: 1, dspLoadOff: 40, dspLoadOn: 20, xrunsOff: 0, xrunsOn: 0 } }];
    r.history = [{ hostClass: "aarch64/4/2400", file: "history", at: "2027-01-15T08:00:00.000Z", key: { uri: "u", digest: "d" }, found: true, windows: { solo: 400, grouped: 10 }, summary: { crashed: false, raisesXruns: false }, unknownKeys: { a: "b" }, verdicts: [{ host: "omx-clap-host", measured: "isolated", adjusted: "in-process", move: "promoted", reason: "history.steady", blockedBy: ["x"] }] }];
    const out = put(r);
    // a word of the history's own may still be refused; none of these fields is unmapped
    expect(out.stderr).not.toContain("field-unmapped");
  });
});

describe("a record run under an adapter host is put: the host is a word of QUALIFICATION_ADAPTER_HOSTS (qualification 1.4.0)", () => {
  for (const host of ["omx-clap-host", "mod-host", "jalv"]) {
    it(`adapter host ${host}`, () => {
      const r = JSON.parse(JSON.stringify(record())) as Record<string, any>;
      r.adapter = { host, measured: true, admitted: true, params: {} };
      const out = put(r);
      expect(out.stderr).not.toContain("word-unknown");
      expect(out.status, out.stderr).toBe(0);
    });
  }
});

describe("plugin-qualification-db reads what the sync asks of it", () => {
  const verdict = (out: { status: number | null; stderr: string }, what: string): void => {
    // a store that is not there is a refusal by name; a verb the command does not have is a usage error
    expect(out.status, `${what}: ${out.stderr}`).not.toBe(2);
    if (out.status !== 0) expect(out.stderr).toMatch(/qualification-db\.[a-z-]+/);
  };

  /** A layer of the test's own with one record in it, so that each shape below is read off a line and never off no line. */
  const layer = (): string[] => {
    const dir = mkdtempSync(join(root, "read-"));
    const out = run(WRITE, ["put", "--scope", "user", "--root", dir, "--offer", "default", "--host-class", "x86-64", "--depth", prequalifierDepth(), "--under-load", "0"], JSON.stringify(record()));
    expect(out.status, out.stderr).toBe(0);
    const files = readdirSync(dir).filter((n) => n.endsWith(".sqlite"));
    expect(files).toHaveLength(1);
    return ["--base", join(dir, "absent.sqlite"), "--user", join(dir, files[0]!)];
  };
  const linesOf = (stdout: string): Record<string, unknown>[] => stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

  it("counts --layer user --json", () => {
    const out = run(READ, ["counts", "--layer", "user", "--json", ...layer()]);
    if (out.status === 2) throw new Error(`unknown verb counts: ${out.stderr.trim()}`);
    verdict(out, "counts");
    expect(linesOf(out.stdout)).toEqual([{ format: "lv2", plugins: 1, offered: expect.any(Number), not_offered: expect.any(Number) }]);
  });

  it("query --json --records --layer user: one object a record, with the record in it", () => {
    const out = run(READ, ["query", "--json", "--records", "--layer", "user", ...layer()]);
    if (out.status === 2) throw new Error(`unknown flag --records or --layer: ${out.stderr.trim()}`);
    verdict(out, "query --records");
    expect(linesOf(out.stdout).map((l) => Object.keys(l))).toEqual([["layer", "sha256", "format", "uri", "offer", "host_class", "set", "record"]]);
  });

  it("query --json --records --layer base --rate --quantum: the shipped records at one cell, none without a base", () => {
    const out = run(READ, ["query", "--json", "--records", "--layer", "base", "--host-class", "no-such-class", "--rate", "48000", "--quantum", "128", ...layer()]);
    if (out.status === 2) throw new Error(`the reader takes no --layer beside a cell: ${out.stderr.trim()}`);
    verdict(out, "query --records --layer base --rate --quantum");
    expect(out.stdout).toBe("");
  });

  it("query --json --records refuses --rate: a record is not a cell", () => {
    const out = run(READ, ["query", "--json", "--records", "--rate", "48000"]);
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/records/);
  });

  it("query --json carries the per-file list of each result, never empty", () => {
    const out = run(READ, ["query", "--json", "--layer", "user", ...layer()]);
    if (out.status === 2) throw new Error(`unknown flag --layer: ${out.stderr.trim()}`);
    verdict(out, "query");
    const results = linesOf(out.stdout) as { files: unknown[] }[];
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r.files.length).toBeGreaterThan(0);
  });
});

describe("an absent base is an empty base layer: the reader's answer", () => {
  // named places of the test's own (--base, --user): no run here opens a user's or the system's store
  it("query and counts exit 0, standard output holds records only, standard error the one base-absent line", () => {
    const dir = mkdtempSync(join(root, "absent-base-"));
    const base = join(dir, "base.sqlite");
    const places = ["--base", base, "--user", join(dir, "user.sqlite")];
    for (const args of [["query", "--json", "--records", ...places], ["query", "--json", ...places], ["counts", "--layer", "user", "--json", ...places]]) {
      const r = run(READ, args);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe(`plugin-qualification-db: base-absent: ${base}: the base layer is empty\n`);
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a base that exists and is no store is still refused by its name, never read as absent", () => {
    const dir = mkdtempSync(join(root, "bad-base-"));
    const base = join(dir, "base.sqlite");
    writeFileSync(base, "not a database");
    const r = run(READ, ["query", "--json", "--records", "--base", base, "--user", join(dir, "user.sqlite")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/qualification-db\.(unreadable|not-a-store)/);
    expect(r.stderr).not.toContain("base-absent");
  });
});
