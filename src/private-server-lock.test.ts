// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * One step at a time on the private JACK servers of a user (plugin-qualification#315): commands started together under the
 * lock never overlap, the lock is free once its holder has ended, killed or not, and one that never gets it says so.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { SPAWNED_ADMISSIONS } from "./host-admission.js";
import { LOCK_BUSY_EXIT, onPrivateServer } from "./private-server-lock.js";

const dir = mkdtempSync(join(tmpdir(), "private-server-lock-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const node = process.execPath;
const ended = (c: ReturnType<typeof spawn>) => new Promise<number | null>((r) => c.on("exit", (code) => r(code)));

describe("the lock of the private servers", () => {
  it("three commands started together run one after the other", async () => {
    const log = join(dir, "log");
    writeFileSync(log, "");
    const body = `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(log)}, "in\\n"); setTimeout(() => fs.appendFileSync(${JSON.stringify(log)}, "out\\n"), 150);`;
    const c = onPrivateServer(node, ["-e", body], 5000, { lock: join(dir, "a.lock") });
    expect(await Promise.all([1, 2, 3].map(() => ended(spawn(c.command, c.args))))).toEqual([0, 0, 0]);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["in", "out", "in", "out", "in", "out"]);
  });

  it("a holder that is killed leaves it free, a process it started and left behind included", () => {
    const lock = join(dir, "b.lock");
    // as the steps do: a detached child, and the step killed at its limit
    const body = `require("node:child_process").spawn("sleep", ["5"], { detached: true, stdio: "ignore" }).unref(); setTimeout(() => {}, 60000);`;
    const held = onPrivateServer(node, ["-e", body], 5000, { lock });
    expect(spawnSync(held.command, held.args, { timeout: 700, killSignal: "SIGKILL" }).signal).toBe("SIGKILL");
    const next = onPrivateServer(node, ["-e", ""], 5000, { lock, waitMs: 1000 });
    expect(spawnSync(next.command, next.args).status).toBe(0);
  });

  it("one that never gets it ends with the status of a busy lock, its command not run", async () => {
    const lock = join(dir, "c.lock");
    const ran = join(dir, "ran");
    writeFileSync(ran, "");
    const up = join(dir, "up");
    const held = onPrivateServer(node, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(up)}, ""); setTimeout(() => {}, 60000)`], 5000, { lock });
    const holder = spawn(held.command, held.args);
    const gone = ended(holder);
    await expect.poll(() => { try { return readFileSync(up, "utf8"); } catch { return undefined; } }, { timeout: 5000 }).toBe("");
    const late = onPrivateServer(node, ["-e", `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "x")`], 5000, { lock, waitMs: 1000 });
    expect(spawnSync(late.command, late.args).status).toBe(LOCK_BUSY_EXIT);
    expect(readFileSync(ran, "utf8")).toBe("");
    holder.kill("SIGKILL");
    await gone;
  });

  it("the time it may wait is added to the command's own limit", () => {
    expect(onPrivateServer(node, [], 5000, { waitMs: 2000 }).timeout).toBe(7000);
  });
});

describe("who takes the lock", () => {
  it.each([["qualify-isolated.ts", "isolated-step.mjs"], ["qualify-pool.ts", "pool-step.mjs"]])("%s starts %s under it", (file, tool) => {
    const lines = readFileSync(new URL(file, import.meta.url), "utf8").split("\n").filter((l) => l.includes(`join(toolsDir(), "${tool}")`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("onPrivateServer(process.execPath");
  });

  it("the adapter's run takes it on a server of this tool, and not on the machine's own", () => {
    // a flock that says it was called and runs nothing
    const bin = mkdtempSync(join(dir, "bin-"));
    writeFileSync(join(bin, "flock"), `#!/bin/sh\necho '{"locked":true}'\n`);
    chmodSync(join(bin, "flock"), 0o755);
    const run = (server: string): unknown => {
      try {
        return SPAWNED_ADMISSIONS.adapter!("urn:none", { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, JACK_DEFAULT_SERVER: server, JACK_NO_START_SERVER: "1" });
      } catch {
        return "no answer";
      }
    };
    expect(run("omx-qualify-1-48000-128")).toEqual({ locked: true });
    expect(run("default")).not.toEqual({ locked: true });
  });
});
