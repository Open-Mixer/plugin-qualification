// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * One asked plugin goes before the long sweep (#153): a request of plugin-hostd must not wait the hours a full sweep
 * takes for the lock. The asked run leaves a marker; the sweep, between two plugins, gives the lock way, takes it back
 * when the asked run is done, and keeps what that run wrote into the state (the plugin it measured is not measured
 * again). The asked run says it holds the lock (onLocked), so a caller's budget counts from there.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { A, B, scratch, stands } from "./one-plugin-stands.support.js";
import { askedMarker, leaveAsk, liveAsks, processStart, readSyncState, runSync } from "./qualify-sync.js";
import { QualificationStore } from "./qualification-store.js";
import { clapAddress } from "./hosting-suitability.js";
import { fakeStore } from "./store-fake.support.js";

let fake = fakeStore();
beforeEach(() => {
  fake = fakeStore();
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const store = (): QualificationStore => new QualificationStore("user", { run: fake.run });

describe("the sweep gives way to an asked plugin between plugins", () => {
  it("an ask that is waiting makes the sweep give the lock way: the asked plugin is done before the sweep, and nothing is measured twice", async () => {
    const m = stands();
    const { settings } = m.settings();
    const target = clapAddress(m.fileOf(B), B);
    mkdirSync(dirname(settings.stateFile), { recursive: true });
    // the asked run's own ask, as it leaves it before waiting for the lock: here a sweep holds the lock first
    const ask = leaveAsk(settings.stateFile);
    const order: string[] = [];
    const sweep = runSync(settings, { qualificationStore: store(), env: m.env, log: () => {} }).then(() => order.push("sweep done"));
    await new Promise((r) => setTimeout(r, 400)); // the sweep holds the lock, then gives it way at its first plugin
    const asked = runSync(m.settings(["--plugin", target]).settings, { plugin: target, qualificationStore: store(), env: m.env, onLocked: () => (rmSync(ask, { force: true }), order.push("asked holds the lock")), log: () => {} }).then(() => order.push("asked done"));
    await Promise.all([sweep, asked]);
    expect(order).toEqual(["asked holds the lock", "asked done", "sweep done"]);
    // the same number of probe steps for each plugin: beta was measured by the asked run and kept by the sweep, not measured again
    const lines = readFileSync(join(m.root, "measured.log"), "utf8").split("\n").filter((l) => l !== "");
    const count = (f: string): number => lines.filter((l) => l === f).length;
    expect(count(m.fileOf(A))).toBeGreaterThan(0);
    expect(count(m.fileOf(B))).toBe(count(m.fileOf(A)));
    expect(liveAsks(settings.stateFile)).toBe(0); // the asked run removed its own ask, and nothing else
  });

  it("an ask whose process is gone, or whose pid another process took, is ignored and removed at once; a live one counts, and two do not delete each other", async () => {
    const m = stands();
    const { settings } = m.settings();
    const dir = askedMarker(settings.stateFile);
    mkdirSync(dir, { recursive: true });
    const dead = spawnSync("true");
    // a process that ran and is gone: its pid and the start time it had
    const gone = spawn("sleep", ["30"]);
    const goneStart = processStart(gone.pid!)!;
    gone.kill("SIGKILL");
    await new Promise((r) => gone.once("close", r));
    writeFileSync(join(dir, "dead"), `${String(gone.pid)} ${goneStart}\n`);
    writeFileSync(join(dir, "reused"), `${String(process.pid)} 1\n`); // a live pid, another process's start time
    writeFileSync(join(dir, "garbage"), "not an ask");
    expect(dead.status).toBe(0);
    expect(liveAsks(settings.stateFile)).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
    const a = leaveAsk(settings.stateFile);
    const b = leaveAsk(settings.stateFile);
    expect(a).not.toBe(b);
    expect(liveAsks(settings.stateFile)).toBe(2);
    rmSync(a);
    expect(liveAsks(settings.stateFile)).toBe(1);
    rmSync(b);
    // a sweep over a dead ask is not delayed: it runs both plugins at once
    writeFileSync(join(dir, "dead"), `${String(gone.pid)} ${goneStart}\n`);
    const t0 = Date.now();
    const summary = await runSync(settings, { qualificationStore: store(), env: m.env, log: () => {} });
    expect(summary?.qualified).toBe(2);
    expect(Date.now() - t0).toBeLessThan(20000);
  });

  it("an ask is written whole and renamed: a half-written one is not an ask yet, and is not removed as a dead one", () => {
    const m = stands();
    const { settings } = m.settings();
    const dir = askedMarker(settings.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".123-abc.tmp"), ""); // the file of an ask being written: empty so far
    expect(liveAsks(settings.stateFile)).toBe(0);
    expect(readdirSync(dir)).toEqual([".123-abc.tmp"]);
    const file = leaveAsk(settings.stateFile);
    expect(readdirSync(dir).sort()).toEqual([".123-abc.tmp", (file.split("/").pop())!].sort());
    expect(liveAsks(settings.stateFile)).toBe(1);
    rmSync(file);
    // one a minute old is of a process that died writing it
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(dir, ".123-abc.tmp"), old, old);
    liveAsks(settings.stateFile);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a state a yielding sweep reads again does not bring back a pin this pass dropped as gone", async () => {
    const m = stands();
    const { settings } = m.settings();
    const first = await runSync(settings, { qualificationStore: store(), env: m.env, log: () => {} });
    expect(first?.qualified).toBe(2);
    // alpha is uninstalled, beta is still there; the state file still holds alpha, as a yielding sweep reads it again
    rmSync(m.fileOf(A));
    const ask = leaveAsk(settings.stateFile);
    const lines: string[] = [];
    const sweep = runSync(settings, { qualificationStore: store(), env: m.env, log: (l) => lines.push(l) });
    await new Promise((r) => setTimeout(r, 300));
    rmSync(ask);
    await sweep;
    expect(lines.join("\n")).toContain("gone, its pin is dropped");
    expect(Object.keys(readSyncState(settings.stateFile).entries).filter((k) => k.includes(A))).toEqual([]);
  });
});
