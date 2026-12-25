// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
//
// The state check of the LV2 measurer (docs/QUALIFICATION-ANALYSIS.md, gap 3): lv2_measure sets every control input
// and every patch:writable parameter away from its default, saves the plugin's state:interface properties beside the
// ports, restores both into a fresh instance and compares every property (saved again) and a short render, then does
// the same into an instance at another rate. A plugin that drops one property on restore is a named failure carrying
// its stage and a one-line reproducer; a faithful one passes.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const BUILD = join(dirname(fileURLToPath(import.meta.url)), "..", "native", "build");
const MEASURE = join(BUILD, "lv2_measure");
const BUNDLES = join(BUILD, "fixtures", "lv2");
const BUILT = [MEASURE, join(BUNDLES, "state.lv2", "state.so")].every((p) => existsSync(p));
const URN = (n: string): string => `urn:plugin-qualify:fixture:${n}`;

interface StateRestore {
  outcome: string;
  stage?: string;
  rate?: number;
  otherRate?: number;
  stageRate?: number;
  params: number;
  properties: number;
  render: string;
  param?: string;
  saved?: number;
  restored?: number;
  detail?: string;
  reproducer?: string;
}

function check(plugin: string, args: readonly string[] = ["48000", "256"]): { status: number | null; state: StateRestore } {
  const r = spawnSync(MEASURE, ["--state-restore", URN(plugin), ...args], {
    encoding: "utf8",
    env: { PATH: process.env["PATH"], LV2_PATH: BUNDLES },
    timeout: 110_000,
  });
  expect(r.signal, r.stderr).toBeNull();
  const line = JSON.parse(r.stdout.trim().split("\n").pop()!) as { uri: string; stateRestore: StateRestore };
  expect(line.uri).toBe(URN(plugin));
  return { status: r.status, state: line.stateRestore };
}

describe("lv2_measure's state check", () => {
  it("a plugin that restores its trim passes: the level port and the trim property compared, the render the same", { timeout: 120_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const { status, state } = check("lv2-state");
    expect(state.outcome, state.detail).toBe("ok");
    expect(status).toBe(0);
    expect(state.params).toBe(1);
    expect(state.properties).toBe(1);
    expect(state.render).toBe("same");
    expect(state.rate).toBe(48000);
    expect(state.otherRate).not.toBe(48000);
  });

  it("a plugin that drops its trim on restore is lost at the params stage, the property and both values named", { timeout: 120_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const { status, state } = check("lv2-state-drops");
    expect(state.outcome).toBe("lost");
    expect(status).toBe(1);
    expect(state.stage).toBe("params");
    expect(state.param).toBe("urn:plugin-qualify:fixture:lv2-state#trim");
    // trim was set to 37% of its range [-1, 1] through patch:Set before the save, and came back at its default
    expect(state.saved).toBeCloseTo(-0.26, 6);
    expect(state.restored).toBe(0);
    expect(state.reproducer).toBe(`LV2_PATH=${BUNDLES} lv2_measure --state-restore ${URN("lv2-state-drops")} 48000 256`);
  });

  it("the measurement line carries the check too, so the probe can write its step", { timeout: 120_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const r = spawnSync(MEASURE, [URN("lv2-state-drops"), "48000", "256", "2", "1"], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"], LV2_PATH: BUNDLES },
      timeout: 110_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const line = JSON.parse(r.stdout) as { instantiated: boolean; stateRestore: StateRestore };
    expect(line.instantiated).toBe(true);
    expect(line.stateRestore.outcome).toBe("lost");
    expect(line.stateRestore.stage).toBe("params");
  });
});
