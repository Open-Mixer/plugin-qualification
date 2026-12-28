// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The probe runner's (`plugin-hostd-probe run`) argument lists: one builder per format, used by the measurement
 * (`probe-runner.ts`) and by a crash's reproducer (`probe-crash.ts`), so the command that replays a run is the one that
 * measured it. A leaf module: it imports declarations only.
 */
import { CLAP_QUALIFY_TIMEOUT_S, CLAP_SWEEP_BLOCKS, CLAP_SWEEP_FRAMES, LV2_HOSTING_BLOCK_FRAMES, LV2_HOSTING_TIMEOUT_S } from "./qualify-declarations.js";

/**
 * What a list of the runner's arguments must be: the verb first, the target last, and the word that the machine is quiet
 * there exactly when the caller gave it. Without that word the runner keeps the measured plugin below the audio threads.
 * PRE: `args` is not empty; an empty list is refused by a throw.
 * POST: `args` as it is; a list that says something else of the machine than `quiet` is refused by a throw.
 */
function ensureRunnerArgs(args: readonly string[], quiet: boolean): string[] {
  if (args.length === 0) throw new TypeError("ensureRunnerArgs: PRE: the runner is started with arguments");
  if (args[0] !== "run" || args.includes("--quiet-machine") !== quiet) throw new Error("ensureRunnerArgs: POST: `run`, and --quiet-machine only when the caller said so");
  return [...args];
}

/**
 * The runner's arguments for a CLAP file; `child` is the prober the runner starts.
 * PRE: at least one rate, and a path to load; anything else is refused by a throw.
 * POST: `run` first and the file (then the plugin's id) last; `--quiet-machine` only when the caller said that nothing plays.
 */
export function clapRunnerArgs(
  options: {
    rates: readonly number[];
    quantum?: number;
    blocks?: number;
    dataBytes?: number;
    offer?: readonly string[];
    quietMachine?: boolean;
    wallS?: number;
    out: string;
    log: string;
    /** The prober the runner starts; absent, the runner's own, as a reproducer names it. */
    child?: string;
  },
  binaryPath: string,
  id: string | undefined,
): string[] {
  if (options.rates.length === 0 || binaryPath === "") throw new TypeError("clapRunnerArgs: PRE: a rate to measure at and a file to load");
  const args = [
    "run",
    ...(options.quietMachine === true ? ["--quiet-machine"] : []),
    ...(options.child === undefined ? [] : ["--child", options.child]),
    "--rates",
    options.rates.join(","),
    "--quantum",
    String(options.quantum ?? CLAP_SWEEP_FRAMES),
    "--blocks",
    String(options.blocks ?? CLAP_SWEEP_BLOCKS),
    ...(options.offer === undefined || options.offer.length === 0 ? [] : ["--offer", options.offer.join(",")]),
    "--wall-s",
    String(options.wallS ?? CLAP_QUALIFY_TIMEOUT_S),
    ...(options.dataBytes === undefined ? [] : ["--data-bytes", String(options.dataBytes)]),
    "--out",
    options.out,
    "--log",
    options.log,
    binaryPath,
    ...(id === undefined ? [] : [id]),
  ];
  return ensureRunnerArgs(args, options.quietMachine === true);
}

/**
 * The runner's arguments for an LV2 plugin, named as `lv2:<uri>` and measured by `lv2_measure`: the one this run
 * located when `child` names it, else the one the runner looks for where the packages install it.
 * PRE: at least one rate, and the plugin's URI; anything else is refused by a throw.
 * POST: `run` first and the plugin last; `--quiet-machine` only when the caller said that nothing plays.
 */
export function lv2RunnerArgs(
  options: { rates: readonly number[]; quantum?: number; dataBytes?: number; quietMachine?: boolean; wallS?: number; out: string; log: string; child?: string },
  uri: string,
): string[] {
  if (options.rates.length === 0 || uri === "") throw new TypeError("lv2RunnerArgs: PRE: a rate to measure at and a plugin to measure");
  const args = [
    "run",
    ...(options.quietMachine === true ? ["--quiet-machine"] : []),
    ...(options.child === undefined ? [] : ["--child", options.child]),
    "--rates",
    options.rates.join(","),
    "--quantum",
    String(options.quantum ?? LV2_HOSTING_BLOCK_FRAMES),
    "--wall-s",
    String(options.wallS ?? LV2_HOSTING_TIMEOUT_S),
    ...(options.dataBytes === undefined ? [] : ["--data-bytes", String(options.dataBytes)]),
    "--out",
    options.out,
    "--log",
    options.log,
    `lv2:${uri}`,
  ];
  return ensureRunnerArgs(args, options.quietMachine === true);
}
