// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A crash, as a probe output records it, and the one command line that replays the run it happened in.
 *
 * The owner's ruling of 2026-12-10: a probe child that died of a signal no limit caused (`probe.crashed`) is
 * `unsuitable`, named by the step it died in and its signal, never `unknown`. A memory limit or an OOM kill is not one:
 * the merge of a run's parts reads those as `probe.memory-limit` and `probe.oom` (probe-merge.ts) before the judge sees
 * them. The probe output holds the facts and this module only reads them, from what the store keeps of them too, so the
 * judge from the store's rows (row-judge.ts) names the same crash as the judge from the probe output:
 *
 * - the step and the signal of the runner's record of the child's end (the last crashed step with a signal: the
 *   store's `probe_end` rows), else neither: nothing is guessed (a record written before it carried probe.ends has none);
 * - the rate and quantum of the first grid cell that crashed (the store's cells; a `probe_end` row has no rate).
 * The step a prober names before it dies, with no signal of its own, waits for !5's descriptor-3 record and its column.
 */
import { ensure } from "./contract-check.js";
import { probeOutcome } from "./probe-domain.js";
import type { ProbeOutput, ProbeStep } from "./probe-output.js";
import { PROBE_RUNNER_DEFAULT } from "./qualify-declarations.js";
import { clapRunnerArgs, lv2RunnerArgs } from "./runner-args.js";

/** The step a probe child died in, with what the probe recorded of it. */
export interface ProbeCrash {
  /** A word of the probe domain's steps (`lifecycle`, `rt-safety`, ...), when the child's end was recorded. */
  readonly step?: string;
  readonly rate?: number;
  readonly quantum?: number;
  /** A word of PROBE_SIGNALS, when the runner recorded how the child ended. */
  readonly signal?: string;
}

/**
 * The crash a probe output records, or `undefined` when its run did not crash.
 * PRE: none.
 * POST: defined exactly when the run's outcome, a step's or a grid point's is `probe.crashed`; its `step` is the step of
 * the child's end, absent when none was recorded; `signal` is the signal the runner recorded, absent when it recorded none; `rate` and
 * `quantum` are the first crashed cell's, absent when no cell crashed.
 */
export function probeCrash(output: ProbeOutput): ProbeCrash | undefined {
  const crashed = probeOutcome("probeCrashed");
  const steps = output.steps.filter((s) => s.outcome === crashed);
  if (output.run.outcome !== crashed && steps.length === 0 && !output.grid.some((p) => p.outcome === crashed)) return undefined;
  const end: ProbeStep | undefined = [...steps].reverse().find((s) => s.signal !== undefined && s.signal !== null && s.signal !== "");
  const point = output.grid.find((p) => p.outcome === crashed);
  const crash: ProbeCrash = {
    ...(end === undefined ? {} : { step: end.step }),
    ...(end?.signal === undefined ? {} : { signal: end.signal }),
    ...(point === undefined ? {} : { rate: point.rate, quantum: point.quantum }),
  };
  ensure((crash.step === undefined) === (end === undefined) && (crash.rate === undefined) === (point === undefined), "probeCrash: the step is the recorded end's and the rate the first crashed cell's, each absent only when not recorded");
  return crash;
}

/**
 * The reason params a crash verdict carries: words and numbers only, as the store keeps them.
 * PRE: none. POST: `step`, `signal`, `rate` and `quantum`, each when the crash holds it, in that order.
 */
export function crashParams(crash: ProbeCrash): Record<string, string | number> {
  const params: Record<string, string | number> = {
    ...(crash.step === undefined ? {} : { step: crash.step }),
    ...(crash.signal === undefined ? {} : { signal: crash.signal }),
    ...(crash.rate === undefined ? {} : { rate: crash.rate }),
    ...(crash.quantum === undefined ? {} : { quantum: crash.quantum }),
  };
  const order = ["step", "signal", "rate", "quantum"];
  ensure(Object.keys(params).every((k, i, ks) => order.includes(k) && (i === 0 || order.indexOf(ks[i - 1]!) < order.indexOf(k))), "crashParams: only step, signal, rate and quantum, in that order");
  return params;
}

/**
 * One shell word.
 * PRE: none. POST: `w` as it is when it needs no quoting, else in single quotes: a shell reads back `w`.
 */
function shellWord(w: string): string {
  const word = /^[A-Za-z0-9_./:=,@%+-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
  ensure(word === w || (word.startsWith("'") && word.endsWith("'")), "shellWord: the word as it is, or quoted");
  return word;
}

/**
 * The one command line that replays the run a crash happened in: the probe runner over the plugin's file (a CLAP) or its
 * `lv2:<uri>`, asked what the run that crashed was asked (its rates in their order, its quantum, its blocks) and writing
 * its document and log in the directory it is started from. The run's rates, not the crash's own: a plugin may die at a
 * rate only after another one. A run that recorded no request is replayed at the rates and the quantum of its cells.
 * PRE: the output's run crashed; another is refused by a throw.
 * POST: one line that starts with the runner's name and ends with the plugin; `undefined` when the output names no rate,
 * asked or measured (rows of a run that took no figures): no rate is guessed.
 */
export function crashReproducer(output: ProbeOutput): string | undefined {
  if (probeCrash(output) === undefined) throw new TypeError("crashReproducer: PRE: a run that crashed");
  const { run, plugin, grid } = output;
  const asked = run.parts?.find((p) => p.outcome === probeOutcome("probeCrashed")) ?? run.request;
  const rates = asked?.rates ?? [...new Set(grid.map((p) => p.rate))];
  if (rates.length === 0) return undefined;
  const quantum = asked?.quantum ?? grid[0]?.quantum;
  const blocks = run.request?.blocks;
  const common = {
    rates,
    ...(quantum === undefined ? {} : { quantum }),
    out: "repro.probe.json",
    log: "repro.stderr.log",
  };
  const offer = output.offer.clapExtensions;
  const args =
    plugin.format === "lv2"
      ? lv2RunnerArgs(common, plugin.id)
      : clapRunnerArgs({ ...common, ...(blocks === undefined ? {} : { blocks }), ...(offer === undefined ? {} : { offer }) }, output.binary.path, plugin.id);
  const line = [PROBE_RUNNER_DEFAULT, ...args].map(shellWord).join(" ");
  ensure(line.startsWith(`${PROBE_RUNNER_DEFAULT} run `) && !line.includes("\n"), "crashReproducer: one line that starts the runner");
  return line;
}
