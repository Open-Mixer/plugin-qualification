// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The qualify runner (R-112, shared-plugin-supervisor §5.8): it takes the request plugin-hostd wrote into its spool,
 * runs the check isolated: plugin-qualify-sync --plugin, which puts the record into the qualification store, where
 * plugin-hostd reads the verdict (the owner's ruling of 2026-11-28: never a pin file in pins_dir). These tests hold the
 * rule's gate for this repo: a spool request is qualified by that command; a check killed by a signal, an OOM kill and
 * a timeout are asked of the store's writer as the refusal of the files, by outcome code, and kept beside the request
 * (that the writer takes it: qualification-store.contract.test.ts); nothing is written into the pins
 * directory; the process runs at idle priority on no audio CPU (a real child, read back from /proc); the spool's own
 * files are written by temporary file and rename; and a run never touches the operator's choice.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { clapAddress } from "./hosting-suitability.js";
import { LOCK_TAKEN_LINE } from "./qualify-sync.js";
import {
  audioCpusOf,
  learnAudioCpus,
  parseCpuList,
  defaultProbe,
  noFiguresArgv,
  storeKeyOf,
  isolatedArgv,
  isolationFor,
  parseRequest,
  runSpoolOnce,
  spawnIsolated,
  writeAtomic,
  type SpoolProbeEnd,
  type SpoolConfig,
  type SpoolDeps,
} from "./qualify-spool.js";

const URI = "clap:/usr/lib/clap/fx.clap#org.example.fx";
const SHA = "a".repeat(64);
const LAYOUT = `omx-layout/1:${"b".repeat(64)}`;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function desk(): { cfg: SpoolConfig; files: { spool: string; pins: string; store: string; accepted: string } } {
  const root = mkdtempSync(join(tmpdir(), "qualify-spool."));
  dirs.push(root);
  const spool = join(root, "state", "plugin-hostd", "qualify");
  const pins = join(root, "pins.d");
  const store = join(root, "state", "plugin-hostd", "pins");
  mkdirSync(spool, { recursive: true });
  mkdirSync(pins, { recursive: true });
  writeFileSync(join(spool, "fx-0001.request"), `uri ${URI}\nfile fx.clap ${SHA}\n`);
  writeFileSync(store, `pin_set ${URI} fx.clap=${SHA} -\n`);
  return { cfg: { spoolDir: spool, budgetMs: 1000, quick: ["plugin-qualify-sync"], scope: "user" }, files: { spool, pins, store, accepted: `${store}.accepted` } };
}

/** The figure-less records the spool asked the writer for: (uri, reason) */
const written: [string, string][] = [];
afterEach(() => written.splice(0));
const deps = (end: SpoolProbeEnd, extra: Partial<SpoolDeps> = {}): SpoolDeps => ({
  audioCpus: () => [0],
  onlineCpus: () => [0, 1, 2, 3],
  recorded: () => true,
  probe: async () => end,
  noFigures: (request, reason) => (written.push([request.uri, reason]), undefined),
  ...extra,
});
/** Whatever a pass left in the pins directory: the packages' alone, so nothing. */
const pinsDirFiles = (dir: string): string[] => readdirSync(dir);

describe("the spool request and the cpus it may run on", () => {
  it("reads the uri and the files the daemon hashed, and refuses a request with no uri", () => {
    expect(parseRequest(`uri ${URI}\nfile fx.clap ${SHA}\n`)).toEqual({ uri: URI, files: [{ path: "fx.clap", sha256: SHA }] });
    expect(parseRequest(`file fx.clap ${SHA}\n`)).toBeUndefined();
  });

  it("the audio cpus are the driver's and every worker's; the qualify cpus are the rest, and none known is one idle cpu, never a refusal", () => {
    expect(audioCpusOf({ driverCpu: 2, perWorker: [{ cpu: 3 }, { cpu: null }] })).toEqual([2, 3]);
    expect(audioCpusOf(null)).toBeUndefined();
    expect(isolationFor([2, 3], [0, 1, 2, 3])).toEqual({ ok: true, cpus: [0, 1] });
    expect(isolationFor([0, 1, 2, 3], [0, 1, 2, 3])).toMatchObject({ ok: true, cpus: [3] });
    expect(isolationFor(undefined, [0, 1])).toMatchObject({ ok: true, cpus: [1], fallback: expect.stringContaining("not known") });
    expect(isolationFor(undefined, [])).toEqual({ ok: false, error: "no cpu is online" });
  });

  it("the argv pins the cpus, idles the scheduler and the io", () => {
    const argv = isolatedArgv({ ok: true, cpus: [0, 1] }, ["plugin-qualify", "x"]);
    expect(argv.join(" ")).toBe("taskset -c 0,1 ionice -c 3 chrt -i 0 plugin-qualify x");
  });
});

describe("the process the runner starts, read back from /proc (sabotage: spawn it with no isolation -> red)", () => {
  it("runs at SCHED_IDLE on no audio cpu", async () => {
    const online = Array.from({ length: Number(spawnSync("nproc").stdout) }, (_, i) => i);
    if (online.length < 2) return; // one cpu has no complement: the runner refuses to run there (tested above)
    const audio = [online[0]!];
    const iso = isolationFor(audio, online);
    if (!iso.ok) throw new Error(iso.error);
    const end = await spawnIsolated(iso, ["sh", "-c", 'grep Cpus_allowed_list /proc/self/status; chrt -p $$'], { timeoutMs: 20000 });
    if (end.kind !== "exited") throw new Error(`the probe did not run: ${JSON.stringify(end)}`);
    const text = end.stdout;
    const allowed = /Cpus_allowed_list:\s*(\S+)/.exec(text)![1]!;
    const cpus = allowed.split(",").flatMap((r) => { const [a, b] = r.split("-").map(Number); return Array.from({ length: (b ?? a!) - a! + 1 }, (_, i) => a! + i); });
    expect(cpus.filter((c) => audio.includes(c)), `the child ran on an audio cpu: ${allowed}`).toEqual([]);
    expect(text).toMatch(/scheduling policy: SCHED_IDLE/);
  });
});

describe("a spool request is qualified into the store, never into the pins directory", () => {
  it("a request removed after the listing, while the first is checked, is passed over and the third is served", async () => {
    const { cfg, files } = desk();
    const other = (n: string): string => clapAddress(`/usr/lib/clap/${n}.clap`, `org.example.${n}`);
    writeFileSync(join(files.spool, "fx-0002.request"), `uri ${other("two")}\nfile two.clap ${SHA}\n`);
    writeFileSync(join(files.spool, "fx-0003.request"), `uri ${other("three")}\nfile three.clap ${SHA}\n`);
    const tried: string[] = [];
    const probe: SpoolDeps["probe"] = async (request) => {
      tried.push(request.uri);
      rmSync(join(files.spool, "fx-0002.request"), { force: true });
      return { kind: "exited", code: 0, stdout: "" };
    };
    const out = await runSpoolOnce(cfg, deps({ kind: "exited", code: 0, stdout: "" }, { probe }));
    expect(tried).toEqual([URI, other("three")]);
    expect(out).toEqual([{ uri: URI, stored: true }, { uri: other("three"), stored: true }]);
  });

  it("a check that ran to its end has put its record in the store: the pass says stored and writes no pin file", async () => {
    const { cfg, files } = desk();
    const out = await runSpoolOnce(cfg, deps({ kind: "exited", code: 0, stdout: "" }));
    expect(out).toEqual([{ uri: URI, stored: true }]);
    expect(pinsDirFiles(files.pins)).toEqual([]);
    expect(JSON.parse(readFileSync(join(files.spool, "fx-0001.verdict"), "utf8"))).toEqual({ uri: URI, stored: true });
    expect(existsSync(join(files.spool, "fx-0001.request"))).toBe(true);
  });

  it("the check is plugin-qualify-sync --plugin <uri>, isolated: the one-plugin qualification that puts the record", async () => {
    const root = mkdtempSync(join(tmpdir(), "qualify-spool-argv."));
    dirs.push(root);
    const said = join(root, "argv");
    const sync = join(root, "plugin-qualify-sync");
    writeFileSync(sync, `#!/bin/sh\necho '${LOCK_TAKEN_LINE}'\nprintf '%s\\n' "$@" > ${said}\n`, { mode: 0o755 });
    const iso = isolationFor([0], [0, 1]);
    if (!iso.ok) throw new Error(iso.error);
    const end = await defaultProbe({ uri: URI, files: [] }, iso, { spoolDir: root, budgetMs: 10_000, quick: [sync, "--system"], scope: "user" });
    expect(end).toEqual({ kind: "exited", code: 0 });
    expect(readFileSync(said, "utf8").trim().split("\n")).toEqual(["--system", "--plugin", URI]);
  });

  it.each([
    { what: "past its budget", ends: "sleep 30", budgetMs: 300, end: { kind: "timeout" } },
    { what: "killed for its memory", ends: "kill -KILL $$", budgetMs: 10_000, end: { kind: "memory-limit" } },
    { what: "crashed", ends: "kill -SEGV $$", budgetMs: 10_000, end: { kind: "signaled", signal: "SIGSEGV" } },
  ])("a check $what ends as that, without its words", async ({ ends, budgetMs, end }) => {
    const iso = isolationFor([0], [0, 1]);
    if (!iso.ok) throw new Error(iso.error);
    expect(await defaultProbe({ uri: URI, files: [] }, iso, { spoolDir: tmpdir(), budgetMs, quick: ["sh", "-c", `echo '${LOCK_TAKEN_LINE}'; ${ends}`], scope: "user" })).toEqual(end);
  });

  it("the check is told it runs on the idle fallback, and only then", async () => {
    const root = mkdtempSync(join(tmpdir(), "qualify-spool-env."));
    dirs.push(root);
    const said = join(root, "env");
    const sync = join(root, "plugin-qualify-sync");
    writeFileSync(sync, `#!/bin/sh\necho '${LOCK_TAKEN_LINE}'\necho "x$PLUGIN_QUALIFY_IDLE_FALLBACK" > ${said}\n`, { mode: 0o755 });
    const cfg = { spoolDir: root, budgetMs: 10_000, quick: [sync], scope: "user" } as const;
    const fallback = isolationFor(undefined, [0, 1]);
    const known = isolationFor([0], [0, 1]);
    if (!fallback.ok || !known.ok) throw new Error("isolation");
    await defaultProbe({ uri: URI, files: [] }, fallback, cfg);
    expect(readFileSync(said, "utf8").trim()).toBe("x1");
    await defaultProbe({ uri: URI, files: [] }, known, cfg);
    expect(readFileSync(said, "utf8").trim()).toBe("x");
  });

  it.each([
    ["a check killed by a signal", { kind: "signaled", signal: "SIGSEGV" } as SpoolProbeEnd, "probe.crashed"],
    ["an OOM kill", { kind: "memory-limit" } as SpoolProbeEnd, "probe.memory-limit"],
    ["the budget passing", { kind: "timeout" } as SpoolProbeEnd, "probe.timeout"],
  ])("%s is the store's figure-less record of the files, refused with %s (decided by the coordinator)", async (_n, end, reason) => {
    const { cfg, files } = desk();
    const out = await runSpoolOnce(cfg, deps(end));
    expect(out).toEqual([{ uri: URI, refused: reason }]);
    expect(written).toEqual([[URI, reason]]);
    expect(pinsDirFiles(files.pins)).toEqual([]);
    expect(JSON.parse(readFileSync(join(files.spool, "fx-0001.verdict"), "utf8"))).toEqual({ uri: URI, stored: true, refused: reason });
  });

  it("the figure-less record is the writer's no-figures verb, the files the daemon hashed in byte order", () => {
    const argv = noFiguresArgv({ spoolDir: "/s", budgetMs: 1, quick: [], scope: "system" },
      { uri: URI, files: [{ path: "z.ttl", sha256: SHA }, { path: "a.so", sha256: SHA }] }, "probe.timeout");
    expect(argv).toEqual(["no-figures", "--scope", "system", "--format", "clap", "--uri", "org.example.fx",
      "--host", "omx-clap-host", "--reason", "probe.timeout", "--file", `a.so=${SHA}`, "--file", `z.ttl=${SHA}`]);
    expect(storeKeyOf("lv2:urn:x")).toEqual({ format: "lv2", uri: "urn:x" });
    expect(storeKeyOf("lv2://host/x")).toEqual({ format: "lv2", uri: "lv2://host/x" });
    expect(storeKeyOf("lv2:lv2://host/x")).toEqual({ format: "lv2", uri: "lv2://host/x" });
  });

  it("a run that failed otherwise (exit 1: a record the writer refused) leaves the store as it was, and the request is tried again", async () => {
    const { cfg, files } = desk();
    const out = await runSpoolOnce(cfg, deps({ kind: "exited", code: 1 }));
    expect(out).toEqual([{ uri: URI, deferred: expect.stringContaining("writer refused") }]);
    expect(written).toEqual([]);
    expect(existsSync(join(files.spool, "fx-0001.verdict"))).toBe(false);
    const again = desk();
    const refused = await runSpoolOnce(again.cfg, deps({ kind: "timeout" }, { noFigures: () => "refused: no-figures-reason" }));
    expect(refused).toEqual([{ uri: URI, unstored: "probe.timeout" }]);
  });

  it("a request that has its end is not qualified again", async () => {
    const { cfg } = desk();
    let runs = 0;
    const d = deps({ kind: "timeout" }, { probe: async () => (runs++, { kind: "timeout" }) });
    await runSpoolOnce(cfg, d);
    await runSpoolOnce(cfg, d);
    expect(runs).toBe(1);
  });

  it("no known audio cpu set still answers the request: one idle cpu, a verdict written", async () => {
    const { cfg, files } = desk();
    const ran: (readonly number[])[] = [];
    const out = await runSpoolOnce(cfg, deps({ kind: "exited", code: 0 }, { audioCpus: () => undefined, probe: async (_r, iso) => (ran.push(iso.cpus), { kind: "exited", code: 0 }) }));
    expect(ran).toEqual([[3]]);
    expect(out).toEqual([{ uri: URI, stored: true }]);
    expect(existsSync(join(files.spool, "fx-0001.verdict"))).toBe(true);
  });
});

describe("a run never touches the operator's choice", () => {
  it("leaves the operator's accepted list and the pin store byte for byte", async () => {
    const { cfg, files } = desk();
    writeFileSync(files.accepted, `# the user's choices\n${URI}\n`);
    const before = [readFileSync(files.accepted), readFileSync(files.store)];
    await runSpoolOnce(cfg, deps({ kind: "signaled", signal: "SIGSEGV" }));
    await runSpoolOnce(cfg, deps({ kind: "exited", code: 0 }));
    expect(readFileSync(files.accepted).equals(before[0]!)).toBe(true);
    expect(readFileSync(files.store).equals(before[1]!)).toBe(true);
  });
});

describe("the spool's files are written by temporary file and rename", () => {
  it("a write that fails before the rename leaves the target as it was and no temporary file", () => {
    const dir = mkdtempSync(join(tmpdir(), "qualify-spool-atomic."));
    dirs.push(dir);
    const target = join(dir, "90-qualify.pins");
    writeFileSync(target, "old\n");
    expect(() => writeAtomic(target, "new\n", () => { throw new Error("killed before the rename"); })).toThrow(/killed/);
    expect(readFileSync(target, "utf8")).toBe("old\n");
    expect(readdirSync(dir)).toEqual(["90-qualify.pins"]);
    const before = statSync(target).ino;
    writeAtomic(target, "new\n");
    expect(readFileSync(target, "utf8")).toBe("new\n");
    // a rename puts a NEW file in place: a reader that had the old one open never sees half of the new (sabotage: write in place -> same inode -> red)
    expect(statSync(target).ino).not.toBe(before);
  });
});

describe("a host with no console learns the audio cpus from qualify.conf (#239)", () => {
  const down: typeof fetch = async () => { throw new Error("connection refused"); };
  const answers = (driverCpu: number, workers: number[]): typeof fetch =>
    (async () => new Response(JSON.stringify({ facts: { driverCpu, perWorker: workers.map((cpu) => ({ cpu })) } }))) as typeof fetch;

  it("reads a cpu list: single cpus and ranges, refusing anything else by name", () => {
    expect(parseCpuList("1-3")).toEqual({ ok: true, cpus: [1, 2, 3] });
    expect(parseCpuList("3, 1,1-2")).toEqual({ ok: true, cpus: [1, 2, 3] });
    for (const bad of ["", "a", "3-1", "1-", "-2", "1;2"]) expect(parseCpuList(bad).ok, bad).toBe(false);
  });

  it("no console and audio_cpus 1-3: the check runs isolated on the other cpus, exactly as with the console's answer", async () => {
    const got = await learnAudioCpus("http://x/api", "audio_cpus 1-3\n", down);
    expect(got).toEqual({ cpus: [1, 2, 3], source: "audio_cpus" });
    const { cfg } = desk();
    const ran: (readonly number[])[] = [];
    const out = await runSpoolOnce(cfg, deps({ kind: "exited", code: 0 }, { audioCpus: () => got.cpus, probe: async (_r, iso) => (ran.push(iso.cpus), { kind: "exited", code: 0 }) }));
    expect(ran).toEqual([[0]]);
    expect(out).toEqual([{ uri: URI, stored: true }]);
  });

  it("no console and no setting: nothing known, and the request is still answered on one idle cpu", async () => {
    for (const conf of [undefined, "# nothing\nbudget_s 60\n", "audio_cpus\n"]) {
      const got = await learnAudioCpus("http://x/api", conf, down);
      expect(got.cpus, String(conf)).toBeUndefined();
    }
    const { cfg } = desk();
    const out = await runSpoolOnce(cfg, deps({ kind: "exited", code: 0 }, { audioCpus: () => undefined }));
    expect(out).toEqual([{ uri: URI, stored: true }]);
  });

  it("the console, when it answers, wins over the setting", async () => {
    expect(await learnAudioCpus("http://x/api", "audio_cpus 1-3\n", answers(2, [3]))).toEqual({ cpus: [2, 3], source: "console" });
  });

  it("a setting that cannot be read is said, and is no cpu list: the check still runs on one idle cpu", async () => {
    const bad = await learnAudioCpus("http://x/api", "audio_cpus 3-1\n", down);
    expect(bad.cpus).toBeUndefined();
    expect(bad.error).toMatch(/audio_cpus/);
    const unknown = await learnAudioCpus("http://x/api", "pin_file /x\n", down);
    expect(unknown.cpus).toBeUndefined();
    expect(unknown.error).toMatch(/pin_file is not a setting/);
  });
});
