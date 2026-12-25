// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
//
// clap-qualify takes ONE instance through every rate as the CLAP spec allows a host to: deactivate, then activate at the
// next rate. A plugin that crashes on that reactivation is a defect: the run ends with the plugin's signal
// (probe.crashed through the probe runner) and stderr names the rates it went between; it is never measured around in
// a new instance (lsp-plugins/lsp-plugins#688).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const BUILD = join(dirname(fileURLToPath(import.meta.url)), "..", "native", "build");
const QUALIFY = join(BUILD, "clap-qualify");
const TRACE = join(BUILD, "fixtures", "reactivation-trace.clap");
const PINNED = join(BUILD, "fixtures-faulty", "rate-pinned.clap");
const BUILT = existsSync(QUALIFY) && existsSync(TRACE) && existsSync(PINNED);
const RATES = [48000, 96000, 44100];

/** The fixture's own trace of the instances the prober's own process made (a forked child's lines carry its pid). */
function traceOf(stderr: string, pid: number): { instance: string; step: string }[] {
  return stderr
    .split("\n")
    .map((l) => /^fixture-trace (\d+) (\S+) (.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && Number(m[1]) === pid)
    .map((m) => ({ instance: m[2]!, step: m[3]! }));
}

describe("clap-qualify reactivates one instance at each rate, as the CLAP spec allows", () => {
  it("a well-behaved plugin: one init, then deactivate -> activate at each next rate, measured at every rate", { timeout: 120_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const r = spawnSync(QUALIFY, ["--rates", RATES.join(","), "--block", "256", "--blocks", "8", TRACE], { encoding: "utf8" });
    expect(r.signal, r.stderr).toBeNull();
    expect(r.status, r.stderr).toBe(0);
    const trace = traceOf(r.stderr, r.pid);
    const inits = trace.filter((t) => t.step === "init");
    // the sabotage arm, a host that never reactivates (an instance made per rate), shows one init per rate here
    expect(inits.length, r.stderr).toBe(1);
    const one = inits[0]!.instance;
    expect(trace.every((t) => t.instance === one), "every step is the one instance's").toBe(true);
    // the rates it was activated at, in order, each change preceded by a deactivate
    const steps = trace.map((t) => t.step);
    const changes: string[] = [];
    let at: string | undefined;
    steps.forEach((s, i) => {
      if (!s.startsWith("activate ")) return;
      if (at !== undefined && s !== at) {
        expect(steps[i - 1], `before ${s}`).toBe("deactivate");
        changes.push(`${at.slice(9)}->${s.slice(9)}`);
      }
      at = s;
    });
    expect(changes.slice(0, RATES.length - 1)).toEqual(["48000->96000", "96000->44100"]);
    const line = JSON.parse(r.stdout.trim().split("\n").pop()!) as { clap: { headlessOk: boolean; latency: Record<string, unknown> } };
    expect(line.clap.headlessOk).toBe(true);
    expect(Object.keys(line.clap.latency).sort()).toEqual(RATES.map(String).sort());
    expect(r.stderr).toContain("activating again at 96000 Hz after 48000 Hz");
  });

  it("a plugin that crashes when activated again at another rate ends the run with its signal, the rates named", { timeout: 120_000 }, (ctx) => {
    if (!BUILT) ctx.skip("no native/build: make -C native deps all");
    const r = spawnSync(QUALIFY, ["--rates", "48000,96000", "--block", "256", "--blocks", "8", PINNED], { encoding: "utf8" });
    // the crash is the plugin's, at the reactivation: no line, no figure, nothing measured around it
    expect(r.signal, r.stderr).toBe("SIGABRT");
    expect(r.stdout).not.toContain('"96000"');
    const said = r.stderr.split("\n").filter((l) => l.startsWith("clap-qualify: "));
    expect(said.at(-1)).toContain("activating again at 96000 Hz after 48000 Hz");
  });
});
