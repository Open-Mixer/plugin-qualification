// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
//
// What the judge makes of the probe's step state-restore (plugin-hostd's probe, from the state check clap-qualify and
// lv2_measure take): a plugin whose state did not come back no longer passes qualification. The runner ends such a run
// by the step's outcome, probe.state-lost, so every profile reads the run as not qualified, deciding by that word, and
// the step that says which stage failed and how to reproduce it stays in the document the record keeps. A state that
// came back changes nothing.
import { describe, expect, it } from "vitest";

import { OMX_CLAP_HOST_PROFILE } from "./host-profiles.js";
import { judgeProbeOutput } from "./probe-judge.js";
import { readProbeOutput, type ProbeOutput } from "./probe-output.js";
import { fixtureJson } from "./probe-output-fixtures.js";

const REPRODUCER = "clap-qualify --state-restore --rates 48000,96000 --block 256 /x/plugin.clap org.example.plugin";

function withStateStep(outcome: string, detail: string, runOutcome?: string): ProbeOutput {
  const doc = fixtureJson("success-msi");
  doc["steps"].push({ step: "state-restore", rate: 48000, quantum: 256, outcome, elapsedMs: 0, detail });
  if (runOutcome !== undefined) {
    doc["run"]["outcome"] = runOutcome;
    doc["run"]["complete"] = false;
  }
  const read = readProbeOutput(JSON.stringify(doc));
  if (!read.ok) throw new Error(read.problem);
  return read.output;
}

describe("the judge reads the state-restore step", () => {
  it("a state that did not come back is not qualified under any profile, deciding probe.state-lost, the step kept", () => {
    const detail = `params: tilt (id 13) did not come back at params: saved -0.26, restored 0; reproducer: ${REPRODUCER}`;
    const output = withStateStep("probe.state-lost", detail, "probe.state-lost");
    const j = judgeProbeOutput(output, [OMX_CLAP_HOST_PROFILE]);
    expect(j.hosts.map((h) => [h.verdict.qualified, h.verdict.deciding])).toEqual([[false, "probe.state-lost"]]);
    expect(j.output.steps.find((s) => s.step === "state-restore")).toMatchObject({ outcome: "probe.state-lost", detail });
  });

  it("a state that came back judges as the same run without the step", () => {
    const before = judgeProbeOutput(withStateStep("probe.not-attempted", "the child's line carries no state check"), [OMX_CLAP_HOST_PROFILE]);
    const after = judgeProbeOutput(withStateStep("probe.ok", "3 parameters and 0 stored properties came back at both rates; render same"), [
      OMX_CLAP_HOST_PROFILE,
    ]);
    expect(after.hosts.map((h) => h.verdict)).toEqual(before.hosts.map((h) => h.verdict));
    expect(after.hosts[0]?.verdict.qualified).toBe(true);
  });
});
