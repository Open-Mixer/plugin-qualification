// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The runner on a default Zynthian (#153): no console, no audio_cpus in qualify.conf, and still every request is
 * answered. The audio cpus are DERIVED from what the system shows (isolated cpus, the pinned threads of the sound
 * server and plugin-hostd); when nothing shows, the check runs on one cpu at idle priority. And a check that did not
 * run to a verdict about the plugin (it waited for the sync's lock, or ended with exit 2) writes no record and no
 * verdict: the request is deferred. The sync's lock is waited for outside the check's budget.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { LOCK_TAKEN_LINE, SYNC_EXIT_MACHINE } from "./qualify-sync.js";
import { type Backoff, DEFER_RETRY_MAX_MS, defaultRecorded, DEFER_RETRY_MS, deriveAudioCpus, exitWhy, nextBackoff, isolationFor, learnAudioCpus, runSpoolOnce, sayOnce, spawnIsolated, type SpoolConfig, type SpoolDeps, type SpoolProbeEnd } from "./qualify-spool.js";

const scratch = mkdtempSync(join(tmpdir(), "spool-derive-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const ONLINE = [0, 1, 2, 3];

/** A fake /proc and /sys: `procs` are [comm, [thread cpu lists]], `isolated` the kernel's isolated list. */
function system(procs: readonly (readonly [string, readonly string[]])[], isolated = ""): { proc: string; sys: string } {
  const root = mkdtempSync(join(scratch, "sys-"));
  const proc = join(root, "proc");
  const sys = join(root, "sys");
  mkdirSync(join(sys, "devices/system/cpu"), { recursive: true });
  writeFileSync(join(sys, "devices/system/cpu/isolated"), `${isolated}\n`);
  procs.forEach(([comm, lists], i) => {
    const dir = join(proc, String(100 + i));
    mkdirSync(join(dir, "task"), { recursive: true });
    writeFileSync(join(dir, "comm"), `${comm}\n`);
    lists.forEach((l, t) => {
      mkdirSync(join(dir, "task", String(200 + t)), { recursive: true });
      writeFileSync(join(dir, "task", String(200 + t), "status"), `Name:\t${comm}\nCpus_allowed_list:\t${l}\n`);
    });
  });
  return { proc, sys };
}

describe("the audio cpus a machine shows without being told", () => {
  it("isolated cpus are the audio's", () => {
    const { proc, sys } = system([["bash", ["0-3"]]], "2-3");
    expect(deriveAudioCpus(ONLINE, proc, sys)).toEqual([2, 3]);
  });

  it("else the pinned threads of the sound server and plugin-hostd; free threads and other programs say nothing", () => {
    const { proc, sys } = system([
      ["pipewire", ["0-3", "3"]],
      ["plugin-hostd", ["2", "0-3"]],
      ["firefox", ["1"]],
    ]);
    expect(deriveAudioCpus(ONLINE, proc, sys)).toEqual([2, 3]);
  });

  it("a machine that pins nothing yields nothing, and so does an empty /proc", () => {
    expect(deriveAudioCpus(ONLINE, ...Object.values(system([["pipewire", ["0-3"]]])) as [string, string])).toBeUndefined();
    expect(deriveAudioCpus(ONLINE, join(scratch, "nope"), join(scratch, "nope"))).toBeUndefined();
  });

  it("the configured value comes first, then the derived one, and the derived one lets the check run on the rest", async () => {
    const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect(await learnAudioCpus("http://x/api", "audio_cpus 0\n", down, () => [2, 3])).toEqual({ cpus: [0], source: "audio_cpus" });
    const got = await learnAudioCpus("http://x/api", undefined, down, () => [2, 3]);
    expect(got).toEqual({ cpus: [2, 3], source: "derived" });
    expect(isolationFor(got.cpus, ONLINE)).toEqual({ ok: true, cpus: [0, 1] });
  });
});

const cfgOf = (): { cfg: SpoolConfig; spool: string } => {
  const spool = join(mkdtempSync(join(scratch, "spool-")), "qualify");
  mkdirSync(spool);
  writeFileSync(join(spool, "a-0001.request"), "uri urn:x:a\nfile a.so aa\n");
  return { cfg: { spoolDir: spool, scope: "system", budgetMs: 1000, quick: [] }, spool };
};
const depsOf = (end: SpoolProbeEnd, written: string[], extra: Partial<SpoolDeps> = {}): SpoolDeps => ({
  audioCpus: () => [0], onlineCpus: () => ONLINE, recorded: () => true, probe: async () => end, noFigures: (_r, reason) => (written.push(reason), undefined), ...extra,
});

describe("a check that is no verdict about the plugin is deferred, never recorded", () => {
  it.each<[string, SpoolProbeEnd]>([
    ["never held the sync's lock", { kind: "deferred", why: "the sync's lock was not free in time" }],
    ["ended with exit 2 (settings, plugin absent, stopped run)", { kind: "exited", code: 2 }],
    ["ended with the machine's exit (every plugin left unmeasured: no JACK server, a denied file)", { kind: "exited", code: SYNC_EXIT_MACHINE }],
    ["ended with exit 1 (a record the store's writer refused)", { kind: "exited", code: 1 }],
  ])("%s: no verdict file, no refusing record, the request stays", async (_n, end) => {
    const { cfg, spool } = cfgOf();
    const written: string[] = [];
    const out = await runSpoolOnce(cfg, depsOf(end, written));
    expect(out).toEqual([{ uri: "urn:x:a", deferred: expect.any(String) }]);
    expect(written).toEqual([]);
    expect(existsSync(join(spool, "a-0001.verdict"))).toBe(false);
  });

  it("a deferred request is not tried again before its pause ends", async () => {
    const { cfg } = cfgOf();
    let runs = 0;
    const notBefore = new Map<string, Backoff>();
    const d = depsOf({ kind: "exited", code: 2 }, [], { notBefore, probe: async () => (runs++, { kind: "exited", code: 2 }) });
    await runSpoolOnce(cfg, d);
    await runSpoolOnce(cfg, d);
    expect(runs).toBe(1);
  });

  it("exit 1 and a crash are still verdicts of the run (the store is as it was, or the figure-less record is written)", async () => {
    const { cfg, spool } = cfgOf();
    const written: string[] = [];
    expect(await runSpoolOnce(cfg, depsOf({ kind: "signaled", signal: "SIGSEGV" }, written))).toEqual([{ uri: "urn:x:a", refused: "probe.crashed" }]);
    expect(written).toEqual(["probe.crashed"]);
    expect(spool).toBeTruthy();
  });
});

describe("the idle fallback is slow by construction: its timeout is deferred, a measured one is a verdict", () => {
  it("one idle cpu (audio cpus not known) that runs out of time files nothing and is tried again; with the cpus known it is a probe.timeout refusal", async () => {
    const a = cfgOf();
    const written: string[] = [];
    const slow = await runSpoolOnce(a.cfg, depsOf({ kind: "timeout" }, written, { audioCpus: () => undefined }));
    expect(slow).toEqual([{ uri: "urn:x:a", deferred: expect.stringContaining("one idle cpu") }]);
    expect(written).toEqual([]);
    expect(existsSync(join(a.spool, "a-0001.verdict"))).toBe(false);
    const b = cfgOf();
    const known = await runSpoolOnce(b.cfg, depsOf({ kind: "timeout" }, written));
    expect(known).toEqual([{ uri: "urn:x:a", refused: "probe.timeout" }]);
    expect(written).toEqual(["probe.timeout"]);
  });

  it("a status that is not 0 is named in words, and 0 is no deferral", () => {
    expect(exitWhy(SYNC_EXIT_MACHINE)).toContain("machine left it unmeasured");
    expect(exitWhy(1)).toContain("writer refused");
    expect(exitWhy(9)).toContain("exit 9");
    expect(() => exitWhy(0)).toThrow(RangeError);
  });
});

describe("a conf that cannot be read still lets the derivation answer, and the error stays said", () => {
  const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
  it.each([["audio_cpus 3-1\n", /audio_cpus/], ["pin_file /x\n", /pin_file is not a setting/]])("%j", async (conf, error) => {
    const got = await learnAudioCpus("http://x/api", conf, down, () => [2, 3]);
    expect(got).toMatchObject({ cpus: [2, 3], source: "derived" });
    expect(got.error).toMatch(error);
    expect((await learnAudioCpus("http://x/api", conf, down)).cpus).toBeUndefined();
  });
});

describe("a deferred request waits longer each time, and the queue goes on without it", () => {
  it("the pause doubles from 5 minutes to a day, and starts again when what it was deferred under changes", () => {
    let b = nextBackoff(undefined, "a", 0);
    expect(b.pause).toBe(DEFER_RETRY_MS);
    const pauses = [b.pause];
    for (let i = 0; i < 12; i++) pauses.push((b = nextBackoff(b, "a", 0)).pause);
    expect(pauses.slice(0, 4)).toEqual([5, 10, 20, 40].map((m) => m * 60000));
    expect(Math.max(...pauses)).toBe(DEFER_RETRY_MAX_MS);
    expect(nextBackoff(b, "other files", 0).pause).toBe(DEFER_RETRY_MS);
  });

  it("a waiting request is skipped while the next one is checked; a changed file or audio cpu set ends the wait", async () => {
    const spool = join(mkdtempSync(join(scratch, "spool-")), "qualify");
    mkdirSync(spool);
    writeFileSync(join(spool, "a-0001.request"), "uri urn:x:a\nfile a.so aa\n");
    writeFileSync(join(spool, "b-0001.request"), "uri urn:x:b\nfile b.so bb\n");
    const cfg: SpoolConfig = { spoolDir: spool, scope: "system", budgetMs: 1000, quick: [] };
    const tried: string[] = [];
    let cpus: number[] = [0];
    const notBefore = new Map();
    const d = (): SpoolDeps => ({ audioCpus: () => cpus, onlineCpus: () => ONLINE, recorded: () => true, notBefore,
      probe: async (r) => (tried.push(r.uri), r.uri === "urn:x:a" ? { kind: "exited", code: 2 } : { kind: "exited", code: 0 }) });
    const first = await runSpoolOnce(cfg, d());
    expect(first.map((o) => ("deferred" in o ? "deferred" : "stored"))).toEqual(["deferred", "stored"]);
    await runSpoolOnce(cfg, d());
    expect(tried).toEqual(["urn:x:a", "urn:x:b"]); // the second pass: a waits, b has its verdict
    expect(notBefore.get("urn:x:a")?.pause).toBe(DEFER_RETRY_MS);
    cpus = [1]; // the machine changed
    await runSpoolOnce(cfg, d());
    expect(tried).toEqual(["urn:x:a", "urn:x:b", "urn:x:a"]);
    expect(notBefore.get("urn:x:a")?.pause).toBe(DEFER_RETRY_MS); // started again, not doubled
    await runSpoolOnce(cfg, d());
    expect(tried.length).toBe(3);
    writeFileSync(join(spool, "a-0001.request"), "uri urn:x:a\nfile a.so CHANGED\n"); // the plugin was reinstalled
    await runSpoolOnce(cfg, d());
    expect(tried.length).toBe(4);
  });
});

describe("what a wait is for", () => {
  const setup = () => {
    const spool = join(mkdtempSync(join(scratch, "spool-")), "qualify");
    mkdirSync(spool);
    writeFileSync(join(spool, "a-0001.request"), "uri urn:x:a\nfile a.so aa\n");
    return { cfg: { spoolDir: spool, scope: "system", budgetMs: 1000, quick: [] } as SpoolConfig, notBefore: new Map<string, Backoff>() };
  };

  it("a wait for the sync's lock keeps the pause (a busy sync is no failure); a failure doubles it", async () => {
    const { cfg, notBefore } = setup();
    const busy: SpoolProbeEnd = { kind: "deferred", why: "the sync's lock was not free in time", lockBusy: true };
    const d = (end: SpoolProbeEnd): SpoolDeps => ({ audioCpus: () => [0], onlineCpus: () => ONLINE, recorded: () => true, notBefore, probe: async () => end });
    await runSpoolOnce(cfg, d(busy));
    notBefore.set("urn:x:a", { ...notBefore.get("urn:x:a")!, until: 0 });
    await runSpoolOnce(cfg, d(busy));
    expect(notBefore.get("urn:x:a")?.pause).toBe(DEFER_RETRY_MS);
    notBefore.set("urn:x:a", { ...notBefore.get("urn:x:a")!, until: 0 });
    await runSpoolOnce(cfg, d({ kind: "exited", code: 2 }));
    expect(notBefore.get("urn:x:a")?.pause).toBe(2 * DEFER_RETRY_MS);
  });

  it("the JACK server coming back (the machine's precondition) ends the wait", async () => {
    const { cfg, notBefore } = setup();
    let precondition = "no server";
    let tried = 0;
    const d = (): SpoolDeps => ({ audioCpus: () => [0], onlineCpus: () => ONLINE, recorded: () => true, notBefore, precondition: () => precondition,
      probe: async () => (tried++, { kind: "exited", code: SYNC_EXIT_MACHINE }) });
    await runSpoolOnce(cfg, d());
    await runSpoolOnce(cfg, d());
    expect(tried).toBe(1);
    precondition = "server up";
    await runSpoolOnce(cfg, d());
    expect(tried).toBe(2);
  });

  it("a store that throws is said, the plugin is not stored, and the runner and its back-off go on", async () => {
    const { cfg, notBefore } = setup();
    const broken = { scopeRecords: () => { throw new Error("the writer is not installed"); } } as never;
    expect(defaultRecorded({ uri: "lv2:urn:x:a", files: [] }, cfg, broken)).toBe(false);
    const out = await runSpoolOnce(cfg, { audioCpus: () => [0], onlineCpus: () => ONLINE, notBefore, recorded: (r, c) => defaultRecorded(r, c, broken), probe: async () => ({ kind: "exited", code: 0 }) });
    expect(out).toEqual([{ uri: "urn:x:a", deferred: expect.stringContaining("no record") }]);
    expect(notBefore.get("urn:x:a")?.pause).toBe(DEFER_RETRY_MS);
  });
});

describe("stored is said only when the record is in the store", () => {
  it("a check that ended 0 with no record is deferred, no verdict written; with the record it is stored", async () => {
    const a = cfgOf();
    const none = await runSpoolOnce(a.cfg, depsOf({ kind: "exited", code: 0 }, [], { recorded: () => false }));
    expect(none).toEqual([{ uri: "urn:x:a", deferred: expect.stringContaining("no record") }]);
    expect(existsSync(join(a.spool, "a-0001.verdict"))).toBe(false);
    const b = cfgOf();
    expect(await runSpoolOnce(b.cfg, depsOf({ kind: "exited", code: 0 }, []))).toEqual([{ uri: "urn:x:a", stored: true }]);
  });
});

describe("the record of a plugin is looked for in the scope's store, by its format and uri", () => {
  it("a CLAP address and an LV2 uri find theirs, another plugin's does not", () => {
    const rec = (format: string, uri: string) => ({ format, uri }) as never;
    const store = (rows: unknown[]) => ({ scopeRecords: () => rows }) as never;
    const cfg: SpoolConfig = { spoolDir: "x", scope: "user", budgetMs: 1, quick: [] };
    expect(defaultRecorded({ uri: "lv2:urn:x:a", files: [] }, cfg, store([rec("lv2", "urn:x:a")]))).toBe(true);
    expect(defaultRecorded({ uri: "lv2:urn:x:a", files: [] }, cfg, store([rec("lv2", "urn:x:b"), rec("clap", "urn:x:a")]))).toBe(false);
    expect(defaultRecorded({ uri: "lv2:urn:x:a", files: [] }, cfg, store([]))).toBe(false);
  });
});

describe("a state is said once", () => {
  it("the same state twice is one line, a change is a second, and going back is said again", () => {
    const lines: string[] = [];
    const say = sayOnce((l) => lines.push(l));
    say("a", "state a");
    say("a", "state a");
    say("b", "state b");
    say("b", "state b");
    say("a", "state a");
    expect(lines).toEqual(["state a", "state b", "state a"]);
  });
});

describe("the sync's lock is waited for outside the budget (sabotage: count the budget from the start -> the second test goes red)", () => {
  const lockedAfter = (waitS: number, runS: number, code = 0): string[] => ["sh", "-c", `sleep ${waitS}; echo '${LOCK_TAKEN_LINE}'; sleep ${runS}; exit ${code}`];
  const iso = { ok: true as const, cpus: [0] };

  it("a wait longer than the budget is not a timeout: the check that then runs within it ends normally", async () => {
    const end = await spawnIsolated(iso, lockedAfter(1.2, 0.2), { timeoutMs: 900, lockLine: LOCK_TAKEN_LINE });
    expect(end.kind).toBe("exited");
  });

  it("a run that holds the lock longer than the budget is a timeout, counted from the lock", async () => {
    const end = await spawnIsolated(iso, lockedAfter(0.2, 3), { timeoutMs: 700, lockLine: LOCK_TAKEN_LINE });
    expect(end.kind).toBe("timeout");
  });

  it("a check that ends before it held the lock is deferred, and one that waits past the wait limit is killed and deferred", async () => {
    expect((await spawnIsolated(iso, ["sh", "-c", "exit 2"], { timeoutMs: 1000, lockLine: LOCK_TAKEN_LINE })).kind).toBe("deferred");
    const end = await spawnIsolated(iso, ["sleep", "30"], { timeoutMs: 1000, lockLine: LOCK_TAKEN_LINE, lockWaitMs: 300 });
    expect(end).toMatchObject({ kind: "deferred", why: expect.stringContaining("lock was not free") });
  });
});
