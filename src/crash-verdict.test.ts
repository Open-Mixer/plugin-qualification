// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A CRASH IN QUALIFICATION IS AN UNSUITABLE VERDICT NAMING THE CRASH, NEVER `unknown` (the owner's ruling of 2026-12-10:
 * "a crash cannot be called unknown, otherwise our qualify is worthless").
 *
 * The found defect: the Zynthian fill of 2026-12-20 (plugin-qualification-db 12bcab8cd,
 * records/rpi5/zynthian-vangelis-fill-1220-48000-256) recorded zynaddsubfx's Reverb, whose LV2 child died of SIGABRT in
 * the lifecycle step at every cell, as `unknown`, unmeasured, deciding probe.crashed, its one reason
 * {rtSafety, unknown, probe.crashed, {}}. fixtures/probe-output/crash-zynreverb-rpi5.json is that probe output, byte for
 * byte (sha256 56543d61...). A run that could not be measured (a timeout, a memory limit, the environment) stays unknown.
 */
import { describe, expect, it } from "vitest";

import { outcomeOfVerdict } from "./distributed-records.js";
import { OMX_CLAP_HOST_PROFILE, OPENMIXER_CONSOLE_PROFILE } from "./host-profiles.js";
import { pinVerdictOf } from "./pins-file.js";
import { crashParams, probeCrash } from "./probe-crash.js";
import { judgeProbeOutput } from "./probe-judge.js";
import { fixtureJson, fixtureText, readFixture, withoutMemoryBudget } from "./probe-output-fixtures.js";
import { readProbeOutput } from "./probe-output.js";
import { qualificationRecordOf } from "./qualification-record.js";

const PROFILES = [withoutMemoryBudget(OPENMIXER_CONSOLE_PROFILE), OMX_CLAP_HOST_PROFILE];
const ZYN = "crash-zynreverb-rpi5";
const ZYN_URI = "http://zynaddsubfx.sourceforge.net/fx#Reverb";

describe("zynaddsubfx Reverb, SIGABRT in its lifecycle step on the Pi (the record that read unknown)", () => {
  it("the probe output is the fill's: crashed at every cell, the child's end SIGABRT", () => {
    const o = readFixture(ZYN);
    expect(o.run.outcome).toBe("probe.crashed");
    expect(o.grid.map((p) => [p.rate, p.quantum, p.outcome])).toEqual([[48000, 128, "probe.crashed"], [48000, 256, "probe.crashed"], [96000, 256, "probe.crashed"]]);
  });

  it("the crash is read with its step, signal and first cell", () => {
    expect(probeCrash(readFixture(ZYN))).toEqual({ step: "lifecycle", signal: "SIGABRT", rate: 48000, quantum: 128 });
    expect(probeCrash(readFixture("success-msi"))).toBeUndefined();
    // the params in the store's order, and nothing for what was not recorded
    expect(Object.keys(crashParams(probeCrash(readFixture(ZYN))!))).toEqual(["step", "signal", "rate", "quantum"]);
    expect(crashParams({ rate: 48000, quantum: 256 })).toEqual({ rate: 48000, quantum: 256 });
  });

  it("every host's verdict is unsuitable, measured, deciding probe.crashed, its reason naming the step and the signal", () => {
    const j = judgeProbeOutput(readFixture(ZYN), PROFILES);
    for (const h of j.hosts) {
      expect(h.verdict).toMatchObject({ measured: true, rating: "unsuitable", qualified: false, deciding: "probe.crashed" });
      expect(h.verdict.rating).not.toBe("unknown");
      expect(h.reasons).toEqual([{ dimension: "stability", rating: "unsuitable", code: "probe.crashed", params: { step: "lifecycle", signal: "SIGABRT", rate: 48000, quantum: 128 } }]);
    }
  });

  it("the record says unsuitable; the sync's outcome is crashed; plugin-hostd's pin is refused", () => {
    const j = judgeProbeOutput(readFixture(ZYN), PROFILES);
    const record = qualificationRecordOf(Buffer.from(fixtureText(ZYN)), j);
    expect(record.plugin.id).toBe(ZYN_URI);
    for (const v of record.verdicts) {
      expect(v).toMatchObject({ measured: true, rating: "unsuitable", deciding: "probe.crashed" });
      expect(outcomeOfVerdict(v)).toBe("crashed");
    }
    for (const h of j.hosts) expect(pinVerdictOf(h.verdict.rating)).toBe("refused");
  });

  it("a run that could not be measured stays unknown: a timeout is no crash", () => {
    const doc = fixtureJson(ZYN);
    doc["run"]["outcome"] = "probe.timeout";
    for (const s of doc["steps"]) if (s["outcome"] === "probe.crashed") { s["outcome"] = "probe.timeout"; delete s["signal"]; }
    for (const p of doc["grid"]) p["outcome"] = "probe.timeout";
    const read = readProbeOutput(JSON.stringify(doc));
    if (!read.ok) throw new Error(read.problem);
    expect(probeCrash(read.output)).toBeUndefined();
    for (const h of judgeProbeOutput(read.output, PROFILES).hosts) expect(h.verdict).toMatchObject({ measured: false, rating: "unknown", deciding: "probe.timeout" });
    const limited = judgeProbeOutput(readFixture("memory-limit-refused"), PROFILES);
    expect(limited.hosts[0]?.verdict).toMatchObject({ measured: false, rating: "unknown", deciding: "probe.memory-limit" });
  });
});
