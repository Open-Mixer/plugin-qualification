// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
//
// The state check (docs/QUALIFICATION-ANALYSIS.md, gap 3): clap-qualify sets every parameter away from its default,
// saves the state, restores it into a fresh instance and compares every parameter and a short render, then restores
// it into an instance at another rate and compares every parameter again. A plugin that drops one parameter on
// restore is a named failure carrying its stage and a one-line reproducer; a faithful one passes; one that renders
// differently every time has no render to compare and says so.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const BUILD = join(dirname(fileURLToPath(import.meta.url)), "..", "native", "build");
const QUALIFY = join(BUILD, "clap-qualify");
const FIXTURE = (name: string): string => join(BUILD, "fixtures", `${name}.clap`);
const NAMES = ["state", "state-drops-param", "state-rate-loss", "state-noise"] as const;
const CRASHES = join(BUILD, "fixtures-faulty", "state-crash.clap");
const BUILT = existsSync(QUALIFY) && existsSync(CRASHES) && NAMES.every((n) => existsSync(FIXTURE(n)));

interface StateRestore {
  outcome: string;
  stage?: string;
  rate?: number;
  otherRate?: number;
  stageRate?: number;
  params: number;
  render: string;
  param?: string;
  saved?: number;
  restored?: number;
  signal?: string;
  detail?: string;
  reproducer?: string;
}

function check(name: string, path = FIXTURE(name)): { status: number | null; state: StateRestore; stderr: string } {
  const r = spawnSync(QUALIFY, ["--state-restore", "--rates", "48000,96000", "--block", "256", path], { encoding: "utf8" });
  expect(r.signal, r.stderr).toBeNull();
  const line = JSON.parse(r.stdout.trim().split("\n").pop()!) as { id: string; stateRestore: StateRestore };
  return { status: r.status, state: line.stateRestore, stderr: r.stderr };
}

describe("clap-qualify's state check", () => {
  it("a plugin that restores every parameter passes: three parameters compared, the render the same", { timeout: 60_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const { status, state, stderr } = check("state");
    expect(state.outcome, stderr).toBe("ok");
    expect(status).toBe(0);
    expect(state.params).toBe(3);
    expect(state.render).toBe("same");
    expect(state.rate).toBe(48000);
    expect(state.otherRate).toBe(96000);
  });

  it("a plugin that drops one parameter on restore is lost at the params stage, the parameter and both values named", { timeout: 60_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const { status, state } = check("state-drops-param");
    expect(state.outcome).toBe("lost");
    expect(status).toBe(1);
    expect(state.stage).toBe("params");
    expect(state.stageRate).toBe(48000);
    expect(state.param).toContain("tilt");
    // tilt was set to 37% of its range [-1, 1] before the save and came back at its default
    expect(state.saved).toBeCloseTo(-0.26, 9);
    expect(state.restored).toBe(0);
    expect(state.reproducer).toMatch(/^clap-qualify --state-restore --rates 48000,96000 --block 256 \S+state-drops-param\.clap org\.freemixer\.plugin-qualify\.fixture\.state-drops-param$/);
  });

  it("the reproducer the record carries gives the same verdict when it is run", { timeout: 60_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const { state } = check("state-drops-param");
    const [, ...args] = state.reproducer!.split(" ");
    const again = spawnSync(QUALIFY, args, { encoding: "utf8" });
    const line = JSON.parse(again.stdout.trim().split("\n").pop()!) as { stateRestore: StateRestore };
    expect(again.status).toBe(1);
    expect({ ...line.stateRestore, reproducer: undefined }).toEqual({ ...state, reproducer: undefined });
  });

  it("a plugin that loses a parameter only when restored at another rate is lost at the params-at-rate stage", { timeout: 60_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const { status, state } = check("state-rate-loss");
    expect(state.outcome).toBe("lost");
    expect(status).toBe(1);
    expect(state.stage).toBe("params-at-rate");
    expect(state.stageRate).toBe(96000);
    expect(state.param).toContain("gain");
  });

  it("a plugin that renders differently every time passes on its parameters, the render not compared", { timeout: 60_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const { status, state } = check("state-noise");
    expect(state.outcome).toBe("ok");
    expect(status).toBe(0);
    expect(state.render).toBe("nondeterministic");
  });

  it("a plugin that dies restoring its state is named by the stage it died in and its signal; the prober lives on", { timeout: 60_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const { status, state } = check("state-crash", CRASHES);
    expect(state.outcome).toBe("crashed");
    expect(status).toBe(1);
    expect(state.stage).toBe("restore");
    expect(state.signal).toBe("SIGABRT");
    expect(state.reproducer).toContain("state-crash.clap");
  });

  it("the measurement line carries the check too, so the probe can write its step", { timeout: 120_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const r = spawnSync(QUALIFY, ["--rates", "48000", "--block", "256", "--blocks", "8", FIXTURE("state-drops-param")], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const line = JSON.parse(r.stdout.trim().split("\n").pop()!) as { stateRestore: StateRestore; clap: { headlessOk: boolean } };
    expect(line.clap.headlessOk).toBe(true);
    expect(line.stateRestore.outcome).toBe("lost");
    expect(line.stateRestore.stage).toBe("params");
    // one rate given: the second restore is at the first declared rate that is not it
    expect(line.stateRestore.otherRate).not.toBe(48000);
  });
});
