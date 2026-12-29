// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The steps of one plugin's pass, and the last of them: `verdict=isolated` means the plugin was seen running alone in a
 * worker of its own (plugin-qualification#249). A plugin the RT-safety step finds unsafe takes the isolated step in the same
 * pass, and so does one that crashed or hung in the probe. The step runs on a private JACK server at the host's rate and
 * quantum, under a plugin-hostd of its own: the plugin is added alone, `worker_list` must show it alone, and a sine plays
 * through it for a window. Only a plugin that was added, stayed alive and gave finite output is isolated. Silence is no
 * fault: a sampler with no sample, a convolver with no response and a synth whose operators are all closed are silent as
 * installed, so the step says so beside `isolated` (code `isolated.silent-output`) and refuses nothing for it. Only a
 * plugin that crashed or hung in the probe has to be heard: its worker is alive and silent while the plugin hangs. A
 * machine that could not run the step decides nothing about the plugin: no verdict word, and the sync tries it again.
 *
 * Every record says which steps judged it. {@link missingSteps} is what the sync refuses a record by; a record from before
 * the steps has no `run` at all, owes the isolated step if its outcome calls for one, and a completion adds it
 * ({@link completeIsolated}), measuring nothing else.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { withRunHome } from "./run-home.js";
import { ensure } from "./contract-check.js";
import { HOST_LISTEN_MS } from "./host-listen.js";
import { onPrivateServer } from "./private-server-lock.js";
import { ADAPTER_PASS_CELLS, startPrivateJack, type JackStarter } from "./qualify-adapter-pass.js";
import type { GridCell } from "./measurement-grid.js";
import { PIN_VERDICTS, pinKeyOf, type PinEntry } from "./pins-file.js";
import { probeOk, readProbeOutput } from "./probe-output.js";
import { HOSTING_CODE } from "./hosting-codes.js";
import type { IsolatedFigures, QualificationRecord, RecordVerdict, RunBlock, RunStep } from "./qualification-record.js";
import { ISOLATED_SIGNAL_TOOL_ENV, ISOLATED_SIGNAL_TOOL_NAME } from "./qualify-declarations.js";
import { locateNativeTool, toolsDir } from "./tool-paths.js";
import { probeOutcome } from "./probe-domain.js";
import type { QualificationStore, ShadowKey } from "./qualification-store.js";

/** The steps of a pass, in the order they run. */
export const RUN_STEP = { scan: "scan", describe: "describe", probe: "probe", rtSafety: "rt-safety", isolated: "isolated", slowLoad: "slow-load" } as const;

/** The results of the steps every record has (`baseSteps`); the words of QUALIFICATION_STEP_RESULTS the store checks. */
export const BASE_STEP_RESULT = { ok: "ok", failed: "failed", notMeasured: "not-measured", unsafe: "unsafe", safe: "safe" } as const;

/** How the slow-load step ended (qualify-sync.ts `measuredPass`): the plugin instantiated under the longer clock, or timed out under it too. */
export const SLOW_LOAD_RESULT = { instantiated: "instantiated", timedOut: "timed-out" } as const;

/**
 * Whether every cell of the record timed out: a plugin never seen running, which a judge from before the slow-load run could
 * not tell from one that loads slowly. Such a record is called for the `slow-load` step, and lacks it until measured again
 * (2026-12-02: 38 of a Raspberry Pi 5's records).
 */
export function timedOutEveryCell(record: Pick<QualificationRecord, "measurements">): boolean {
  const timeout = probeOutcome("probeTimeout");
  return record.measurements.grid.length > 0 && record.measurements.grid.every((p) => p.outcome === timeout);
}

export const ISOLATED_RESULT = { isolated: "isolated", refused: "refused", notRun: "not-run" } as const;

/** Why the step refused a plugin, or why it could not run. */
export const ISOLATED_CODE = {
  crashed: "isolated.crashed",
  notAdded: "isolated.not-added",
  noWorker: "isolated.no-worker",
  notAlone: "isolated.not-alone",
  nonFinite: "isolated.non-finite-output",
  silent: "isolated.silent-output",
  noServer: "isolated.no-private-server",
  noHost: "isolated.no-host",
} as const;

/**
 * plugin-hostd's answer to an `add` of a plugin whose verdict is `refused`. The step is what gives that verdict, so to the
 * step it says nothing of the plugin.
 */
export const ALREADY_REFUSED = -516;

/**
 * Whether the plugin crashed or hung in the probe: it never reached a verdict in-process, so it takes the isolated step as well.
 * PRE: none. POST: true for `probe.crashed` and `probe.timeout`, false for every other outcome.
 */
const probeFailedHard = (record: QualificationRecord): boolean => {
  const failed = [probeOutcome("probeCrashed"), probeOutcome("probeTimeout")].includes(record.probe.outcome);
  ensure(!failed || record.probe.outcome !== probeOutcome("probeOk"), "probeFailedHard: a probe that went well did not fail");
  return failed;
};

/** What one run of the step saw. A run that never reached the plugin says `started: false`, and `problem`. */
export interface IsolatedRunFacts {
  readonly started: boolean;
  readonly problem?: string;
  readonly added?: boolean;
  /** How many workers `worker_list` showed, and how many instances the plugin's holds. */
  readonly workers?: number;
  readonly instancesInWorker?: number;
  readonly alive?: boolean;
  readonly latencyFrames?: number;
  readonly cpuPercent?: number;
  readonly xruns?: number;
  readonly finite?: boolean;
  readonly silent?: boolean;
  /** How many of the plugin's MIDI inputs the notes were linked to; none for a plugin that has none. */
  readonly midiInputsLinked?: number;
}

export type IsolatedRunner = (uri: string, cell: GridCell, env: Readonly<Record<string, string | undefined>>) => IsolatedRunFacts;

/**
 * The decision table of the step, with the figures it took. Pure.
 * PRE: none (a fact the run did not give is read as not seen).
 * POST: one step of the isolated kind: `not-run` when the run never started, `refused` with the code of the first fault
 * found, else `isolated`, which carries the silent-output code when the plugin gave no sound at its defaults.
 */
export function judgeIsolatedRun(run: IsolatedRunFacts): RunStep {
  const step = (result: string, code?: string, detail?: string): RunStep => ({
    step: RUN_STEP.isolated,
    result,
    ...(code === undefined ? {} : { code }),
    ...(detail === undefined ? {} : { detail }),
    ...(figuresOf(run) === undefined ? {} : { figures: figuresOf(run)! }),
  });
  if (!run.started) return step(ISOLATED_RESULT.notRun, ISOLATED_CODE.noHost, run.problem);
  if (run.added !== true) return step(ISOLATED_RESULT.refused, ISOLATED_CODE.notAdded, run.problem);
  if (run.alive !== true) return step(ISOLATED_RESULT.refused, ISOLATED_CODE.crashed, run.problem);
  if ((run.workers ?? 0) < 1) return step(ISOLATED_RESULT.refused, ISOLATED_CODE.noWorker);
  if (run.workers !== 1 || run.instancesInWorker !== 1) return step(ISOLATED_RESULT.refused, ISOLATED_CODE.notAlone);
  if (run.finite !== true) return step(ISOLATED_RESULT.refused, ISOLATED_CODE.nonFinite);
  if (run.silent !== false) {
    const linked = run.midiInputsLinked;
    return step(ISOLATED_RESULT.isolated, ISOLATED_CODE.silent, linked === undefined ? undefined : linked === 0 ? "no note input to link: a sine played at its audio inputs" : `notes held on ${String(linked)} MIDI input${linked === 1 ? "" : "s"} and a sine at its audio inputs`);
  }
  ensure(run.finite && run.silent === false, "judgeIsolatedRun: a step with no code is of a finite run that sounded");
  return step(ISOLATED_RESULT.isolated);
}

/**
 * The isolated step of one record: {@link judgeIsolatedRun}'s, and for a plugin that crashed or hung in the probe silence is
 * a refusal. A plugin whose process() never returns leaves its worker alive and its output silent, so only sound says that
 * it ran; what is silent as installed and never failed is placed as any other. Pure.
 * PRE: none (a fact the run did not give is read as not seen).
 * POST: `isolated` for a plugin that failed in the probe only when it was heard; every other step is judgeIsolatedRun's.
 */
export function isolatedStepOf(record: QualificationRecord, run: IsolatedRunFacts): RunStep {
  const judged = judgeIsolatedRun(run);
  const unheard = probeFailedHard(record) && judged.result === ISOLATED_RESULT.isolated && judged.code === ISOLATED_CODE.silent;
  const step = unheard ? { ...judged, result: ISOLATED_RESULT.refused } : judged;
  ensure(step.result !== ISOLATED_RESULT.isolated || !probeFailedHard(record) || run.silent === false, "isolatedStepOf: a plugin that failed in the probe is isolated only when heard");
  return step;
}

function figuresOf(run: IsolatedRunFacts): IsolatedFigures | undefined {
  if (run.latencyFrames === undefined && run.cpuPercent === undefined && run.xruns === undefined && run.midiInputsLinked === undefined) return undefined;
  return {
    ...(run.latencyFrames === undefined ? {} : { latencyFrames: run.latencyFrames }),
    ...(run.cpuPercent === undefined ? {} : { cpuPercent: run.cpuPercent }),
    ...(run.xruns === undefined ? {} : { xruns: run.xruns }),
    ...(run.midiInputsLinked === undefined ? {} : { midiInputsLinked: run.midiInputsLinked }),
  };
}

/**
 * A verdict whose only gap is memory nobody measured: it reads `unknown` and every reason that is not `suitable` is
 * `hosting.memory.unmeasured`, or a `conditional` one the isolated step answers (an RT violation seen in the run). Nothing
 * says the plugin is unfit, so it is hosted in a worker of its own until its footprint is measured, and the isolated step
 * is what shows it running alone. A conditional reason beside the memory gap owes the step as a conditional verdict does:
 * whether one run saw a violation and another did not must not decide whether the step is run (#319).
 */
export function memoryGapOnly(v: Pick<RecordVerdict, "measured" | "rating" | "reasons">): boolean {
  if (!v.measured || v.rating !== "unknown") return false;
  const open = v.reasons.filter((r) => r.rating !== "suitable");
  return open.some((r) => r.code === HOSTING_CODE.memoryUnmeasured) && open.every((r) => r.code === HOSTING_CODE.memoryUnmeasured || r.rating === "conditional");
}

/**
 * Whether a record's outcome calls for the isolated step: rated `conditional` by some host, a memory gap and nothing else
 * unanswered, or a probe that crashed or hung.
 * PRE: none (a record with no verdict owes it only for its probe). POST: true exactly in those three cases.
 */
export function owesIsolated(record: QualificationRecord): boolean {
  const owes = probeFailedHard(record) || record.verdicts.some((v) => v.measured && (v.rating === "conditional" || memoryGapOnly(v)));
  ensure(owes || !probeFailedHard(record), "owesIsolated: a plugin that failed in the probe owes the step");
  return owes;
}

/**
 * The pin a record can give back to a plugin whose state lost it: the bytes the probe pinned, and the word of a decided
 * isolated step (`isolated` or `refused`). `undefined` when the record holds no whole pin or the step decided nothing.
 * PRE: none (a record with no isolated step, a step not run, or no whole pin is answered `undefined`).
 * POST: `undefined` as said; else an entry keyed `pinKeyOf(record.plugin, join(root, record.binary.path))` over the files sorted by
 * path and the layout, whose verdict word follows the step and the host's verdict as `pinAfterStep` gives it.
 */
export function pinFromRecord(record: QualificationRecord, root: string, host: string): PinEntry | undefined {
  const step = record.run?.steps.find((s) => s.step === RUN_STEP.isolated);
  if (step === undefined || step.result === ISOLATED_RESULT.notRun) return undefined;
  const { files, layout } = record.binary;
  if (files === undefined || files.length === 0 || layout === undefined) return undefined;
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const uri = pinKeyOf(record.plugin, join(root, record.binary.path));
  const pin = pinAfterStep({ uri, integrity: { files: sorted, layout } }, step, ratedUnsuitable(record, host));
  ensure(pin?.uri === uri && pin.verdict !== undefined, "pinFromRecord: a decided step gives a pin of its own key and a word");
  return pin;
}

/**
 * Whether a step of the isolated kind is a verdict. A refusal is one: the plugin was tried and the answer is no. Decided
 * nothing, so owed and tried again by a pass: a step that could not run; a refusal for silence alone, which an older tool
 * gave; a plugin not added because the store already refused it ({@link ALREADY_REFUSED}), the old verdict answering
 * instead of the plugin; and one not added with no word why, which is every one read back from the store, whose rows hold
 * no detail: an add takes seconds, and a refusal nobody can explain is not kept for good.
 * PRE: none (a step of another kind is answered false).
 * POST: true exactly when `s` is an isolated step whose answer stands; false when a pass owes the step again.
 */
export function isolatedDecided(s: RunStep): boolean {
  const decided = s.step === RUN_STEP.isolated && s.result !== ISOLATED_RESULT.notRun && !(s.result === ISOLATED_RESULT.refused && (s.code === ISOLATED_CODE.silent || (s.code === ISOLATED_CODE.notAdded && !saysWhy(s.detail))));
  ensure(!decided || s.step === RUN_STEP.isolated, "isolatedDecided: only an isolated step decides");
  return decided;
}

/**
 * Whether a not-added step says what refused the plugin, and that it was not its own earlier verdict.
 * PRE: none (`undefined` is a step with no detail).
 * POST: false for no detail and for one that names the {@link ALREADY_REFUSED} answer; else true.
 */
function saysWhy(detail: string | undefined): boolean {
  const says = detail !== undefined && !new RegExp(`answered ${String(ALREADY_REFUSED)}\\b`).test(detail);
  ensure(!says || detail !== undefined, "saysWhy: no detail says nothing");
  return says;
}

/**
 * Whether the record holds a finished isolated step, of whatever answer: nothing about it is owed. A refusal for silence is
 * finished for a plugin that crashed or hung in the probe, as {@link isolatedStepOf} gives it, and `isolated` with that
 * code is not.
 * PRE: none (a record with no run is answered false). POST: false when the record holds no isolated step.
 */
export function isolatedFinished(record: QualificationRecord): boolean {
  const finished = (s: RunStep): boolean => (probeFailedHard(record) && s.code === ISOLATED_CODE.silent ? s.result === ISOLATED_RESULT.refused : isolatedDecided(s));
  const step = record.run?.steps.find((s) => s.step === RUN_STEP.isolated && finished(s));
  ensure(step === undefined || step.result !== ISOLATED_RESULT.notRun, "isolatedFinished: a step not run finishes nothing");
  return step !== undefined;
}

/** Whether the isolated step saw this plugin running alone. A record's word alone never says so. */
export function provenAlone(record: QualificationRecord): boolean {
  return record.run?.steps.some((s) => s.step === RUN_STEP.isolated && s.result === ISOLATED_RESULT.isolated) === true;
}

/** The steps a record's outcome calls for. */
export function stepsCalledFor(record: QualificationRecord): readonly string[] {
  return [
    RUN_STEP.scan,
    RUN_STEP.describe,
    RUN_STEP.probe,
    ...(record.probe.outcome === probeOk() ? [RUN_STEP.rtSafety] : []),
    ...(owesIsolated(record) ? [RUN_STEP.isolated] : []),
    ...(timedOutEveryCell(record) ? [RUN_STEP.slowLoad] : []),
  ];
}

/**
 * The steps a record that carries a `run` lacks, for the sync to refuse it by. A record from before the steps has none to
 * lack: it has no `run`, or, in the store (whose `run_id` column is required), a run with no step at all, which no sync
 * ever writes.
 */
export function missingSteps(record: QualificationRecord): readonly string[] {
  if (record.run === undefined || record.run.steps.length === 0) return [];
  const had = new Set(record.run.steps.map((s) => s.step));
  return stepsCalledFor(record).filter((s) => !had.has(s));
}

/**
 * The steps every record has by the time it is written, from what it says of them. Pure.
 * PRE: none (a typed record; `describeProblem`, when given, is the problem the description met).
 * POST: scan, describe and probe, and rt-safety when the probe was ok; every result a word of BASE_STEP_RESULT or the probe's outcome.
 */
export function baseSteps(record: QualificationRecord, describeProblem?: string): RunStep[] {
  const measured = record.measurements.grid.some((p) => p.rtSafety !== undefined);
  const steps: RunStep[] = [
    { step: RUN_STEP.scan, result: BASE_STEP_RESULT.ok },
    describeProblem === undefined ? { step: RUN_STEP.describe, result: BASE_STEP_RESULT.ok } : { step: RUN_STEP.describe, result: BASE_STEP_RESULT.failed, detail: describeProblem },
    { step: RUN_STEP.probe, result: record.probe.outcome },
    ...(record.probe.outcome === probeOk()
      ? [{ step: RUN_STEP.rtSafety, result: !measured ? BASE_STEP_RESULT.notMeasured : record.verdicts.some((v) => v.rating === "conditional") ? BASE_STEP_RESULT.unsafe : BASE_STEP_RESULT.safe }]
      : []),
  ];
  ensure(steps.length >= 3 && steps[0]!.step === RUN_STEP.scan && steps[2]!.step === RUN_STEP.probe, "baseSteps: POST scan, describe and probe lead the steps");
  return steps;
}

/** How long the sine plays, and what a step may take beyond it: the host's start and its answers. */
export const ISOLATED_WINDOW_MS = 3000;
const ISOLATED_STEP_SLACK_MS = HOST_LISTEN_MS + 85000;

/**
 * The step as it runs on a device: a private server at the cell, and `tools/isolated-step.mjs` under it.
 * PRE: `jack` starts a private server, or answers `undefined` when none came up.
 * POST: a runner that throws for no plugin and leaves no server behind: what the step saw, or `started: false` with the
 * problem when nothing was learned about the plugin.
 */
export function spawnedIsolatedRunner(jack: JackStarter = startPrivateJack): IsolatedRunner {
  return (uri, cell, env) => {
    const signal = locateNativeTool(ISOLATED_SIGNAL_TOOL_NAME, env, existsSync).path;
    if (signal === undefined) return { started: false, problem: `no ${ISOLATED_SIGNAL_TOOL_NAME}` };
    const server = jack(cell);
    if (server === undefined) return { started: false, problem: `${ISOLATED_CODE.noServer} at ${String(cell.rate)}/${String(cell.quantum)}` };
    try {
      const step = onPrivateServer(process.execPath, [join(toolsDir(), "isolated-step.mjs"), uri, String(ISOLATED_WINDOW_MS)], ISOLATED_WINDOW_MS + ISOLATED_STEP_SLACK_MS);
      const r = spawnSync(step.command, step.args, {
        encoding: "utf8",
        timeout: step.timeout,
        killSignal: "SIGKILL",
        env: { ...withRunHome(env), JACK_DEFAULT_SERVER: server.name, [ISOLATED_SIGNAL_TOOL_ENV]: signal },
      });
      if (r.error !== undefined || r.status !== 0) return { started: false, problem: `isolated-step: ${r.error?.message ?? `exit ${String(r.status)}`}: ${(r.stderr ?? "").trim()}` };
      const facts = JSON.parse(r.stdout) as IsolatedRunFacts;
      ensure(typeof facts.started === "boolean", "spawnedIsolatedRunner: the step says whether it learned anything of the plugin");
      return facts;
    } finally {
      server.stop();
    }
  };
}

/** The cell the step runs at: the rate and quantum the host's cost was judged at, else the first cell a Pi runs. */
export function isolatedCell(record: QualificationRecord, host: string): GridCell {
  const at = record.cost.find((c) => c.host === host) ?? record.cost[0];
  return at === undefined ? ADAPTER_PASS_CELLS[0]! : { rate: at.rate, quantum: at.quantum };
}

/**
 * Whether a host's measured verdict refuses the plugin: it crashed, or is over budget. The step cannot answer that. Pure.
 * PRE: none (a host with no verdict, or an unmeasured one, is answered false). POST: none (the answer is a plain boolean).
 */
export function ratedUnsuitable(record: QualificationRecord, host: string): boolean {
  return record.verdicts.some((v) => v.host === host && v.measured && v.rating === "unsuitable");
}

/**
 * The pin once the step has spoken: its verdict word follows the step, and a step that could not run leaves none. A plugin
 * `unsuitable` by its measured verdict ({@link ratedUnsuitable}) stays `refused` whatever the step saw: one run alone that
 * went well does not take back a crash. Pure.
 * PRE: none (no pin is answered `undefined`).
 * POST: the pin's key and files unchanged; an unsuitable plugin's word is `refused`.
 */
export function pinAfterStep(pin: PinEntry | undefined, step: RunStep, unsuitable: boolean): PinEntry | undefined {
  if (pin === undefined) return undefined;
  const { verdict: _had, ...rest } = pin;
  const result = unsuitable ? ISOLATED_RESULT.refused : step.result;
  const word = PIN_VERDICTS.find((v) => v === result);
  const after: PinEntry = word === undefined ? rest : { ...rest, verdict: word };
  ensure(after.uri === pin.uri && after.integrity === pin.integrity && (!unsuitable || after.verdict === ISOLATED_RESULT.refused), "pinAfterStep: the same pin, refused when unsuitable");
  return after;
}

/** The run id of a record: its run's, else the one its last re-judge names; a record the store exports always has a run. */
export function runIdOf(record: QualificationRecord): string | undefined {
  return record.run?.id ?? record.rejudged?.figures.runId;
}

/**
 * The missing isolated step of a record already judged: the run keeps its id and gains the step, and nothing else is
 * measured. Puts the record whole.
 * PRE: none (a record that owes nothing is answered; the store refuses a key it cannot hold the record under).
 * POST: `undefined`, and nothing put, when the record owes no step, holds a finished one or has no run id to extend; else the
 *   record put, holding exactly one isolated step, as {@link isolatedStepOf} gives it.
 */
export function completeIsolated(store: QualificationStore, key: ShadowKey, record: QualificationRecord, uri: string, cell: GridCell, runner: IsolatedRunner, env: Readonly<Record<string, string | undefined>>): { readonly record: QualificationRecord; readonly step: RunStep } | undefined {
  const isStep = (s: RunStep): boolean => s.step === RUN_STEP.isolated;
  if (!owesIsolated(record) || isolatedFinished(record)) return undefined;
  const id = runIdOf(record);
  if (id === undefined) return undefined;
  const step = isolatedStepOf(record, runner(uri, cell, env));
  const run: RunBlock = { id, steps: [...(record.run?.steps ?? baseSteps(record)).filter((s) => !isStep(s)), step] };
  const next = { ...record, run };
  store.put(key, next);
  ensure(run.steps.filter(isStep).length === 1, "completeIsolated: the run holds one isolated step");
  return { record: next, step };
}
