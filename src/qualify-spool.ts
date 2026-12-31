// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The qualify runner (R-112, shared-plugin-supervisor §5.8). plugin-hostd writes one request per plugin that has no
 * verdict into a spool beside its pin store (`<state>/plugin-hostd/qualify/*.request`: a line `uri <uri>`, then one
 * `file <path> <sha256>` per file it hashed) and says so; this runs the QUICK check for it and always records a verdict.
 *
 * - ISOLATED: the check is started under `taskset` on the cpus the console's audio threads do NOT hold, at SCHED_IDLE
 *   (`chrt -i`) and idle io (`ionice -c 3`), never in a worker. The audio cpus are the console's own declaration
 *   (`/console/rt-split` facts: the driver's cpu and every worker's); on a host with no console (a Zynthian) they are
 *   the `audio_cpus` setting of qualify.conf (plugin-qualification#239), else what the machine shows (isolated cpus, the pinned
 *   threads of the sound server and plugin-hostd); when none is known the check still runs, at idle priority on one cpu
 *   alone. A check that never held the sync's lock, or ended with status 2, is no verdict about the plugin: deferred.
 * - THE VERDICT GOES INTO THE STORE (the owner's ruling of 2026-11-28, plugin-hostd's spec of that day): the check is
 *   `plugin-qualify-sync --plugin <uri>`, the one-plugin qualification, which puts the plugin's record into the
 *   qualification store through its writer; plugin-hostd reads the verdict from there at its next tick. Nothing is
 *   written into the pins directory, which holds the packages' pins alone.
 * - A CHECK THAT RAN AND ENDED WITH NO FIGURES (killed by a signal, at its memory limit, or past its budget) is a
 *   refusal in the store: the spool writes the store's figure-less record of the files the daemon hashed, its reason
 *   `probe.crashed`, `probe.memory-limit` or `probe.timeout` (QUALIFICATION_NO_FIGURES_REASONS), through the store's
 *   writer (`plugin-qualification-db-write no-figures`), and plugin-hostd answers -516 for those files until the
 *   operator's `pin_accept`, as the pin file made it (decided by the coordinator 2026-11-28, the owner to confirm).
 *   A run that failed otherwise leaves the store as it was, and the plugin stays bypassed. Every end is kept beside the
 *   request (`<request>.verdict`), so it is not run again.
 * - ONE WRITER PER KIND: this writes nothing the daemon owns. The operator's `pin_accept` (the `.accepted` list) and
 *   `pin_clear` are the daemon's, and the store's records are its writer's. Every file is written by a temporary file
 *   in the same directory renamed over the target.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

import { LOCK_TAKEN_LINE, SYNC_CONF, SYNC_EXIT_MACHINE, parseSyncConf } from "./qualify-sync.js";
import { clapAddressParts } from "./hosting-suitability.js";
import { ensure } from "./contract-check.js";
import { QualificationStore, SPAWNED_STORE } from "./qualification-store.js";


export interface SpoolRequest {
  readonly uri: string;
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
}

/** The request file's lines; undefined for one that names no uri. */
export function parseRequest(text: string): SpoolRequest | undefined {
  let uri: string | undefined;
  const files: { path: string; sha256: string }[] = [];
  for (const line of text.split("\n")) {
    const at = line.indexOf(" ");
    if (at < 0) continue;
    const key = line.slice(0, at);
    const rest = line.slice(at + 1);
    if (key === "uri") uri = rest;
    else if (key === "file") {
      const cut = rest.lastIndexOf(" ");
      if (cut > 0) files.push({ path: rest.slice(0, cut), sha256: rest.slice(cut + 1) });
    }
  }
  return uri === undefined ? undefined : { uri, files };
}

/** The cpus the console's audio threads hold, from the facts `/console/rt-split` serves; undefined when it has none. */
export function audioCpusOf(facts: { readonly driverCpu: number | null; readonly perWorker: readonly { readonly cpu: number | null }[] } | null): number[] | undefined {
  if (facts === null) return undefined;
  const cpus = new Set<number>();
  if (facts.driverCpu !== null) cpus.add(facts.driverCpu);
  for (const w of facts.perWorker) if (w.cpu !== null) cpus.add(w.cpu);
  return cpus.size === 0 ? undefined : [...cpus].sort((a, b) => a - b);
}

export type Isolation =
  | { readonly ok: true; readonly cpus: readonly number[]; readonly fallback?: string }
  | { readonly ok: false; readonly error: string };
/** An isolation that holds: only this one may start a check. */
export type Isolated = Extract<Isolation, { readonly ok: true }>;

/**
 * The cpus a check may run on: every online cpu that is not an audio cpu. When the audio cpus are not known, nothing
 * defers: the check runs at idle priority on the last online cpu alone, one cpu being the limit it may take (`fallback`
 * says so), so a plugin is never left unchecked for want of a declaration.
 * PRE: `online` lists the online cpus, ascending. POST: `ok` with at least one cpu, every cpu online, and none an audio cpu unless `fallback` says so; or `ok: false` for no online cpu.
 */
export function isolationFor(audio: readonly number[] | undefined, online: readonly number[]): Isolation {
  if (!Array.isArray(online)) throw new TypeError("isolationFor: the online cpus are a list");
  let out: Isolation;
  if (online.length === 0) out = { ok: false, error: "no cpu is online" };
  else if (audio === undefined) out = { ok: true, cpus: [online[online.length - 1]!], fallback: "the audio cpus are not known: one cpu at idle priority" };
  else {
    const cpus = online.filter((c) => !audio.includes(c));
    out = cpus.length === 0 ? { ok: true, cpus: [online[online.length - 1]!], fallback: "every cpu holds audio: one cpu at idle priority" } : { ok: true, cpus };
  }
  ensure(!out.ok || (out.cpus.length > 0 && out.cpus.every((c) => online.includes(c))), "isolationFor: a check has a cpu, an online one");
  return out;
}

/** The command line that runs `argv` on those cpus only, at idle scheduling and idle io. */
export function isolatedArgv(iso: Isolated, argv: readonly string[]): string[] {
  return ["taskset", "-c", iso.cpus.join(","), "ionice", "-c", "3", "chrt", "-i", "0", ...argv];
}

export type SpoolProbeEnd =
  | { readonly kind: "exited"; readonly code: number; readonly stdout?: string }
  | { readonly kind: "signaled"; readonly signal: string }
  | { readonly kind: "memory-limit" }
  | { readonly kind: "timeout" }
  /** The check did not run to a verdict about the plugin (it never held the sync's lock, or ended with a status that is not about the plugin): nothing is recorded, the request stays. */
  | { readonly kind: "deferred"; readonly why: string; /** The wait for the sync's lock ran out: a busy sync, not something that fails again for the same reason. */ readonly lockBusy?: true };

/**
 * Start `argv` isolated and wait for its end: the budget kills the whole process group; a kill that is not ours is the memory limit.
 * PRE: `iso` holds at least one cpu; `argv` is not empty; `timeoutMs` is positive.
 * POST: one end: `deferred` when `lockLine` is named and never read (the child ended, or `lockWaitMs` passed), else `exited`, `signaled`, `memory-limit` or `timeout`, the budget counted from the lock line when there is one.
 */
export async function spawnIsolated(iso: Isolated, argv: readonly string[], opts: { readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv; readonly lockLine?: string; readonly lockWaitMs?: number }): Promise<SpoolProbeEnd & { stdout: string }>{
  if (iso.cpus.length === 0 || argv.length === 0) throw new TypeError("spawnIsolated: a cpu and a command are given");
  const end = await spawnIsolatedRun(iso, argv, opts);
  ensure(typeof end.stdout === "string" && (end.kind !== "deferred" || opts.lockLine !== undefined), "spawnIsolated: one end, a deferral only for a check that is waited for its lock");
  return end;
}

/**
 * The run itself: see {@link spawnIsolated}.
 * PRE: `iso` holds a cpu and `argv` a command (the caller checked). POST: the one end, settled once, its words in `stdout`.
 */
function spawnIsolatedRun(iso: Isolated, argv: readonly string[], opts: { readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv; readonly lockLine?: string; readonly lockWaitMs?: number }): Promise<SpoolProbeEnd & { stdout: string }> {
  if (iso.cpus.length === 0) throw new TypeError("spawnIsolatedRun: a cpu");
  return new Promise((resolveEnd) => {
    const resolve = (e: SpoolProbeEnd & { stdout: string }): void => { ensure(typeof e.stdout === "string", "spawnIsolatedRun: the end carries its words"); resolveEnd(e); };
    const [cmd, ...args] = isolatedArgv(iso, argv);
    const child = spawn(cmd!, args, { detached: true, stdio: ["ignore", "pipe", "ignore"], env: opts.env ?? process.env });
    let stdout = "";
    let timedOut = false;
    let waitedOut = false;
    // with a lock line the budget counts from the child's saying it holds the sync's lock, never from the wait for it
    let locked = opts.lockLine === undefined;
    const kill = (): void => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone already */ } };
    let timer = locked ? setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs) : undefined;
    const waiter = locked ? undefined : setTimeout(() => { waitedOut = true; kill(); }, opts.lockWaitMs ?? 6 * 3600 * 1000);
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      if (!locked && stdout.split("\n").includes(opts.lockLine!)) {
        locked = true;
        clearTimeout(waiter);
        timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
      }
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(waiter);
      if (!locked) resolve({ kind: "deferred", why: waitedOut ? "the sync's lock was not free in time" : `the check ended (${signal ?? `exit ${String(code)}`}) before it held the sync's lock`, ...(waitedOut ? { lockBusy: true as const } : {}), stdout });
      else if (timedOut) resolve({ kind: "timeout", stdout });
      else if (signal === "SIGKILL") resolve({ kind: "memory-limit", stdout });
      else if (signal !== null) resolve({ kind: "signaled", signal, stdout });
      else resolve({ kind: "exited", code: code ?? 1, stdout });
    });
    child.on("error", () => { clearTimeout(timer); clearTimeout(waiter); locked = true; resolve({ kind: "exited", code: 127, stdout }); });
  });
}

/** A file written by a temporary file in its directory renamed over it; `beforeRename` is the seam a test kills the write at. */
export function writeAtomic(target: string, text: string, beforeRename?: () => void): void {
  const tmp = `${target}.tmp.${process.pid}`;
  mkdirSync(dirname(target), { recursive: true });
  const fd = openSync(tmp, "w", 0o644);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    beforeRename?.();
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* never written */ }
    throw e;
  }
}

export interface SpoolConfig {
  readonly spoolDir: string;
  /** The store's scope a figure-less record is written into. */
  readonly scope: "user" | "system";
  readonly budgetMs: number;
  /** The check's command, `plugin-qualify-sync` and its arguments (the store's scope); `--plugin <uri>` is appended. */
  readonly quick: readonly string[];
}

/** How long a request whose check did not run to a verdict waits before the same runner tries it again, first; each deferral doubles it. */
export const DEFER_RETRY_MS = 5 * 60 * 1000;
/** The longest a check waits for the sync's lock: a sweep gives way between plugins, so a wait this long is a sweep in a long item, and the queue goes on without it. */
export const LOCK_WAIT_MS = 30 * 60 * 1000;
/** The longest pause between two tries of one request. */
export const DEFER_RETRY_MAX_MS = 24 * 3600 * 1000;

/** What the runner keeps of a deferred request: when it may be tried again, the pause that was used, and what it was deferred under. */
export interface Backoff {
  readonly until: number;
  readonly pause: number;
  /** The plugin's files and the machine's state (audio cpus, online cpus) at the deferral: a change of either ends the wait. */
  readonly under: string;
}

/**
 * The next pause of a request deferred now.
 * PRE: `before` is the request's last backoff, if any, `under` what it is deferred under. POST: the pause doubles while `under` is the
 * same and `grow` (a busy sync's lock is a wait, not a failure: `grow` false keeps the pause), from {@link DEFER_RETRY_MS} to at most
 * {@link DEFER_RETRY_MAX_MS}; a different `under` starts it again.
 */
export function nextBackoff(before: Backoff | undefined, under: string, now: number, grow = true): Backoff {
  if (typeof under !== "string" || !Number.isFinite(now)) throw new TypeError("nextBackoff: what it is deferred under, and the time");
  const pause = before === undefined || before.under !== under ? DEFER_RETRY_MS : grow ? Math.min(before.pause * 2, DEFER_RETRY_MAX_MS) : before.pause;
  const out = { until: now + pause, pause, under };
  ensure(out.pause >= DEFER_RETRY_MS && out.pause <= DEFER_RETRY_MAX_MS, "nextBackoff: a pause between the first and the longest");
  return out;
}

export interface SpoolDeps {
  /** When each deferred request may be tried again (kept by the caller across passes); absent, every pass tries it. */
  readonly notBefore?: Map<string, Backoff>;
  /** True when the store holds a record of the request's plugin; a check that ended 0 with none is not stored. The default asks the scope's store. */
  /** What the machine's sound needs now (the JACK servers a client reaches): a change of it ends a wait. */
  readonly precondition?: () => string;
  readonly recorded?: (request: SpoolRequest, cfg: SpoolConfig) => boolean;
  readonly audioCpus: () => readonly number[] | undefined;
  readonly onlineCpus: () => readonly number[];
  /** Runs the isolated check of one request; the default starts the quick check, isolated. */
  readonly probe: (request: SpoolRequest, iso: Isolated, cfg: SpoolConfig) => Promise<SpoolProbeEnd>;
  /** Writes the store's figure-less record of a request; the default runs the writer. undefined, or the writer's refusal. */
  readonly noFigures?: (request: SpoolRequest, reason: string, cfg: SpoolConfig) => string | undefined;
}

/**
 * The store's names of a plugin-hostd uri: a CLAP address by `clap` and its id (clapAddressParts), an LV2 plugin by `lv2` and its URI.
 * PRE: none (any string). POST: `{ format: "clap", uri: <id, else uri> }` for a CLAP address, else `{ format: "lv2" }` with
 * `uri` stripped of one leading `lv2:`, which `lv2://host/x` does not have: that is a uri of the scheme lv2.
 */
export function storeKeyOf(uri: string): { readonly format: "clap" | "lv2"; readonly uri: string } {
  const parts = clapAddressParts(uri);
  const key: { readonly format: "clap" | "lv2"; readonly uri: string } =
    parts !== undefined ? { format: "clap", uri: parts.id ?? uri } : { format: "lv2", uri: uri.replace(/^lv2:(?!\/\/)/, "") };
  ensure((key.format === "clap") === (parts !== undefined), "storeKeyOf: a CLAP address is stored by clap, anything else by lv2");
  return key;
}

/**
 * What the store's writer is told for the figure-less record of a request.
 * PRE: `reason` is not empty (the writer checks the word, and a request with no file, by code).
 * POST: the verb first, and one `--file <path>=<sha256>` for every file of the request, in byte order of the path.
 */
export function noFiguresArgv(cfg: SpoolConfig, request: SpoolRequest, reason: string): string[] {
  if (reason === "") throw new TypeError("noFiguresArgv: a check with no figures names the reason it ended with");
  const key = storeKeyOf(request.uri);
  const files = [...request.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const args = ["no-figures", "--scope", cfg.scope, "--format", key.format, "--uri", key.uri, "--host", "omx-clap-host", "--reason", reason,
    ...files.flatMap((f) => ["--file", `${f.path}=${f.sha256}`])];
  ensure(files.length === request.files.length && files.every((f, i) => i === 0 || files[i - 1]!.path <= f.path), "noFiguresArgv: every file is named, in byte order of the path");
  return args;
}

/**
 * The default: the writer run the one way this package calls it ({@link SPAWNED_STORE}, which names the installed contract
 * directory: run by hand it has none on a machine without the -devel packages, and refuses every record).
 * PRE: `reason` is not empty.
 * POST: undefined exactly when the writer exited 0, so the record is in the store; else its refusal, never empty (checked).
 */
export const defaultNoFigures: NonNullable<SpoolDeps["noFigures"]> = (request, reason, cfg) => {
  if (reason === "") throw new TypeError("defaultNoFigures: a check with no figures names the reason it ended with");
  const r = SPAWNED_STORE("write", noFiguresArgv(cfg, request, reason));
  if (r.status === 0) return undefined;
  const refusal = r.stderr.trim() || (r.missing === true ? "the command is not installed" : `exit ${String(r.status)}`);
  ensure(refusal !== "", "defaultNoFigures: a refusal says why");
  return refusal;
};

export type SpoolOutcome =
  /** The check ran to its end: its record is in the store, and plugin-hostd reads the verdict there. */
  | { readonly uri: string; readonly stored: true }
  /** The check ran and ended with no figures: the store's figure-less record refuses its files. */
  | { readonly uri: string; readonly refused: string }
  /** The check ended with no record (a failed run, or a figure-less record the writer refused): the store is as it was. */
  | { readonly uri: string; readonly unstored: string }
  | { readonly uri: string; readonly deferred: string };

/**
 * How a check ended: a record in the store, or the outcome code of an end that left none.
 * PRE: `end` is a probe end.
 * POST: `stored: true` for a check that exited 0, else the outcome code of the end (a deferred end carries its own words).
 */
function outcomeOf(end: SpoolProbeEnd): { stored: true } | { stored: false; reason: string } {
  if (typeof end?.kind !== "string") throw new TypeError("outcomeOf: a probe end");
  const out = outcomeOfKind(end);
  ensure(out.stored || out.reason !== "", "outcomeOf: an end with no record names its reason");
  return out;
}

/**
 * The mapping itself: see {@link outcomeOf}.
 * PRE: `end` is a probe end. POST: a record in the store, or the outcome code of the end.
 */
function outcomeOfKind(end: SpoolProbeEnd): { stored: true } | { stored: false; reason: string } {
  if (end === undefined) throw new TypeError("outcomeOfKind: a probe end");
  if (end.kind === "exited" && end.code !== 0) throw new RangeError("outcomeOfKind: a status that is not 0 is deferred by the pass, never filed");
  const out: { stored: true } | { stored: false; reason: string } =
    end.kind === "signaled" ? { stored: false, reason: "probe.crashed" }
    : end.kind === "memory-limit" ? { stored: false, reason: "probe.memory-limit" }
    : end.kind === "timeout" ? { stored: false, reason: "probe.timeout" }
    : end.kind === "deferred" ? { stored: false, reason: end.why }
    : { stored: true };
  ensure(out.stored || out.reason !== "", "outcomeOfKind: an end with no record names its reason");
  return out;
}

/**
 * Whether the scope's store holds a record of the request's plugin, asked of the store itself.
 * PRE: `request.uri` is not empty; `store` is the scope's own unless a test stands in. POST: true exactly when `query --records` of the scope lists a record of its format and uri; false, said, when the store cannot be asked (never a throw).
 */
export function defaultRecorded(request: SpoolRequest, cfg: SpoolConfig, store: QualificationStore = new QualificationStore(cfg.scope)): boolean {
  if (request.uri === "") throw new TypeError("defaultRecorded: a request names its plugin");
  const key = storeKeyOf(request.uri);
  let found: boolean;
  try {
    found = store.scopeRecords().some((r) => r.format === key.format && r.uri === key.uri);
  } catch (e) {
    // a store that cannot answer is not a record: said, and the plugin is not stored; the runner and its back-off go on
    process.stderr.write(`plugin-qualify-spool: ${request.uri}: the store could not be asked for its record (${e instanceof Error ? e.message : String(e)}); not stored\n`);
    found = false;
  }
  ensure(typeof found === "boolean", "defaultRecorded: a yes or a no");
  return found;
}

/**
 * Why a check that exited with `code` is deferred, in words.
 * PRE: `code` is a whole number other than 0. POST: a sentence naming the status.
 */
export function exitWhy(code: number): string {
  if (!Number.isInteger(code) || code === 0) throw new RangeError("exitWhy: a status that is not 0");
  const why = code === 2 ? "exit 2: its settings, the plugin's absence, or a stopped run"
    : code === SYNC_EXIT_MACHINE ? `exit ${String(code)}: the machine left it unmeasured (no JACK server, a file it may not read)`
    : code === 1 ? "exit 1: the store's writer refused its record"
    : `exit ${String(code)}`;
  ensure(why.startsWith("exit"), "exitWhy: names the status");
  return `the check could not run to its end (${why})`;
}

/**
 * One pass over the spool: each request without a verdict is qualified, one at a time.
 * PRE: `cfg.spoolDir` names the spool (absent is an empty pass); `deps` answer for the cpus and the check.
 * POST: one outcome per request tried, in name order: a request that has a verdict is skipped; a deferred one (no cpu online, a check that held no lock, exit 2, a pause not over) writes neither record nor verdict.
 */
export async function runSpoolOnce(cfg: SpoolConfig, deps: SpoolDeps): Promise<SpoolOutcome[]> {
  if (typeof cfg.spoolDir !== "string" || cfg.spoolDir === "") throw new TypeError("runSpoolOnce: the spool directory is named");
  const done = await spoolPass(cfg, deps);
  ensure(done.every((o) => typeof o.uri === "string" && o.uri !== ""), "runSpoolOnce: every outcome names its request");
  return done;
}

/**
 * The pass itself: see {@link runSpoolOnce}.
 * PRE: `cfg.spoolDir` is named. POST: the outcomes, one per request tried; a request removed between the listing and its
 * read is not tried and ends nothing (any other read error is thrown).
 */
async function spoolPass(cfg: SpoolConfig, deps: SpoolDeps): Promise<SpoolOutcome[]> {
  if (cfg.spoolDir === "") throw new TypeError("spoolPass: the spool directory");
  const out: SpoolOutcome[] = [];
  const done = (o: SpoolOutcome[]): SpoolOutcome[] => {
    ensure(o.every((x) => x.uri !== ""), "spoolPass: every outcome names its request");
    return o;
  };
  if (!existsSync(cfg.spoolDir)) return done(out);
  for (const name of readdirSync(cfg.spoolDir).filter((f) => f.endsWith(".request")).sort()) {
    const path = join(cfg.spoolDir, name);
    const verdictPath = path.replace(/\.request$/, ".verdict");
    if (existsSync(verdictPath)) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // the request was removed since the listing: the next one
      throw e;
    }
    const request = parseRequest(text);
    if (request === undefined) continue;
    const iso = isolationFor(deps.audioCpus(), deps.onlineCpus());
    if (!iso.ok) {
      process.stderr.write(`plugin-qualify-spool: ${request.uri}: not run: ${iso.error}\n`);
      out.push({ uri: request.uri, deferred: iso.error });
      continue;
    }
    // what a wait is under: the plugin's files and the machine's audio cpus; another of either ends it, for a plugin that was reinstalled or a machine that changed
    const under = JSON.stringify([request.files, deps.audioCpus() ?? null, deps.onlineCpus(), deps.precondition?.() ?? null]);
    const held = deps.notBefore?.get(request.uri);
    if (held !== undefined && held.under === under && Date.now() < held.until) continue;
    const end = await deps.probe(request, iso, cfg);
    // not a verdict about the plugin: no record, no verdict file, and the same request is tried again after a pause
    // an exit that is not 0 says the check could not be taken to its end (its settings, a machine that left every plugin
    // unmeasured, a record the store's writer refused): none of it is a verdict about the plugin. And on the idle fallback (one
    // cpu, the audio cpus not known) running out of time is the slow cpu's, not the plugin's.
    const slowFallback = end.kind === "timeout" && iso.fallback !== undefined;
    if (end.kind === "deferred" || (end.kind === "exited" && end.code !== 0) || slowFallback) {
      const why = end.kind === "deferred" ? end.why : end.kind === "exited" ? exitWhy(end.code) : "the check ran out of time on one idle cpu (the audio cpus are not known): not a verdict about the plugin";
      const next = nextBackoff(deps.notBefore?.get(request.uri), under, Date.now(), !(end.kind === "deferred" && end.lockBusy === true));
      deps.notBefore?.set(request.uri, next);
      process.stderr.write(`plugin-qualify-spool: ${request.uri}: deferred: ${why}; next try in ${String(Math.round(next.pause / 60000))} min, or when its files or the audio cpus change\n`);
      out.push({ uri: request.uri, deferred: why });
      continue;
    }
    const result = outcomeOf(end);
    // a check that ended 0 has put its record in the store; one that did not is no verdict, whatever its status said
    if (result.stored && !(deps.recorded ?? defaultRecorded)(request, cfg)) {
      const why = "the check ended 0 but the store holds no record of the plugin";
      const next = nextBackoff(deps.notBefore?.get(request.uri), under, Date.now());
      deps.notBefore?.set(request.uri, next);
      process.stderr.write(`plugin-qualify-spool: ${request.uri}: deferred: ${why}; next try in ${String(Math.round(next.pause / 60000))} min, or when its files or the audio cpus change\n`);
      out.push({ uri: request.uri, deferred: why });
      continue;
    }
    deps.notBefore?.delete(request.uri);
    if (result.stored) {
      writeAtomic(verdictPath, JSON.stringify({ uri: request.uri, stored: true }) + "\n");
      out.push({ uri: request.uri, stored: true });
      continue;
    }
    const figureless = end.kind === "signaled" || end.kind === "memory-limit" || end.kind === "timeout";
    const refusal = figureless ? (deps.noFigures ?? defaultNoFigures)(request, result.reason, cfg) : undefined;
    if (figureless && refusal === undefined) {
      writeAtomic(verdictPath, JSON.stringify({ uri: request.uri, stored: true, refused: result.reason }) + "\n");
      out.push({ uri: request.uri, refused: result.reason });
      continue;
    }
    if (refusal !== undefined) process.stderr.write(`plugin-qualify-spool: ${request.uri}: the store's writer refused the record of ${result.reason}: ${refusal}\n`);
    writeAtomic(verdictPath, JSON.stringify({ uri: request.uri, stored: false, reason: result.reason }) + "\n");
    out.push({ uri: request.uri, unstored: result.reason });
  }
  return done(out);
}

/**
 * The default check: the one-plugin qualification of the request's plugin, isolated, which puts its record in the store.
 * PRE: `iso` holds at least one cpu; `cfg.quick` names the sync command.
 * POST: the end of the isolated one-plugin check; a check that never said it held the sync lock is `deferred`.
 */
export const defaultProbe: SpoolDeps["probe"] = async (request, iso, cfg) => {
  if (request.uri === "" || cfg.quick.length === 0) throw new TypeError("defaultProbe: a request and the check's command");
  const end = await spawnIsolated(iso, [...cfg.quick, "--plugin", request.uri], { timeoutMs: cfg.budgetMs, lockLine: LOCK_TAKEN_LINE, lockWaitMs: LOCK_WAIT_MS, ...(iso.fallback === undefined ? {} : { env: { ...process.env, PLUGIN_QUALIFY_IDLE_FALLBACK: "1" } }) });
  const { stdout: _words, ...out } = end;
  ensure(!("stdout" in out), "defaultProbe: the check's words are not carried");
  return out;
};

/** The audio cpus as the console serves them (`GET /console/rt-split`, its `facts`), or undefined when it cannot be read. */
export async function consoleAudioCpus(base: string, fetcher: typeof fetch = fetch): Promise<number[] | undefined> {
  try {
    const res = await fetcher(`${base.replace(/\/$/, "")}/console/rt-split`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as { facts?: Parameters<typeof audioCpusOf>[0] };
    return audioCpusOf(body.facts ?? null);
  } catch {
    return undefined;
  }
}

/** A cpu list as the kernel and plugin-hostd's `audio_cores` write it: `1-3`, `0,2`, `1,3-4`; the cpus sorted, each once. */
export function parseCpuList(text: string): { readonly ok: true; readonly cpus: number[] } | { readonly ok: false; readonly error: string } {
  const cpus = new Set<number>();
  for (const part of text.split(",").map((p) => p.trim())) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (m === null) return { ok: false, error: `${JSON.stringify(text)} is not a cpu list (1-3, or 0,2)` };
    const [lo, hi] = [Number(m[1]), Number(m[2] ?? m[1])];
    if (hi < lo) return { ok: false, error: `${JSON.stringify(text)}: the range ${part} runs backwards` };
    for (let c = lo; c <= hi; c++) cpus.add(c);
  }
  return { ok: true, cpus: [...cpus].sort((a, b) => a - b) };
}

export interface LearnedCpus {
  readonly cpus?: number[];
  readonly source?: "console" | "audio_cpus" | "derived";
  /** Why the setting could not be used: said by the caller; the cpus are then not known. */
  readonly error?: string;
}

/** The programs whose threads are the audio's: the sound servers and plugin-hostd (by the name the kernel gives the process). */
export const AUDIO_PROGRAMS: readonly string[] = ["pipewire", "jackd", "jackdbus", "jackdbus-real", "plugin-hostd", "scsynth", "carla"];

/**
 * The audio cpus a machine shows without being told: the cpus the kernel isolates (`isolated`, a cpu list the audio is
 * pinned to), else the union of the affinities of the threads of the sound server and plugin-hostd that are pinned
 * (an affinity of fewer cpus than are online). A thread free to run anywhere says nothing, so a machine that pins
 * nothing yields undefined.
 * PRE: `online` is a list; `proc` and `sys` name a /proc and a /sys (a test names its own). POST: sorted cpus, each once and online, or undefined; a file that cannot be read is not found.
 */
export function deriveAudioCpus(online: readonly number[], proc = "/proc", sys = "/sys"): number[] | undefined {
  if (!Array.isArray(online)) throw new TypeError("deriveAudioCpus: the online cpus are a list");
  const found = readCpus(online, proc, sys);
  ensure(found === undefined || (found.length > 0 && found.every((c, i) => online.includes(c) && (i === 0 || found[i - 1]! < c))), "deriveAudioCpus: sorted, each once, all online");
  return found;
}

/**
 * Reads /sys and /proc: see {@link deriveAudioCpus}.
 * PRE: `online` is a list. POST: the cpus found, sorted, or undefined.
 */
function readCpus(online: readonly number[], proc: string, sys: string): number[] | undefined {
  if (!Array.isArray(online)) throw new TypeError("readCpus: the online cpus are a list");
  const done = (cpus: number[] | undefined): number[] | undefined => {
    ensure(cpus === undefined || cpus.every((c, i) => online.includes(c) && (i === 0 || cpus[i - 1]! < c)), "readCpus: sorted, each once, all online");
    return cpus;
  };
  try {
    const isolated = parseCpuList(readFileSync(join(sys, "devices/system/cpu/isolated"), "utf8").trim());
    if (isolated.ok && isolated.cpus.length > 0) return done(isolated.cpus.filter((c) => online.includes(c)));
  } catch { /* no such file: none isolated */ }
  const pinned = new Set<number>();
  try {
    for (const pid of readdirSync(proc).filter((d) => /^\d+$/.test(d))) {
      let comm: string;
      try { comm = readFileSync(join(proc, pid, "comm"), "utf8").trim(); } catch { continue; }
      if (!AUDIO_PROGRAMS.includes(comm)) continue;
      let tids: string[];
      try { tids = readdirSync(join(proc, pid, "task")); } catch { continue; }
      for (const tid of tids) {
        try {
          const line = /^Cpus_allowed_list:\s*(\S+)/m.exec(readFileSync(join(proc, pid, "task", tid, "status"), "utf8"))?.[1];
          const list = line === undefined ? undefined : parseCpuList(line);
          if (list?.ok === true && list.cpus.filter((c) => online.includes(c)).length < online.length) for (const c of list.cpus) if (online.includes(c)) pinned.add(c);
        } catch { /* the thread ended */ }
      }
    }
  } catch { /* no /proc */ }
  return done(pinned.size === 0 ? undefined : [...pinned].sort((a, b) => a - b));
}

/**
 * The audio cpus, from the first source that has them: the console when it answers (its own declaration of the audio
 * threads it runs), else `audio_cpus` of qualify.conf (`confText`, undefined for no file), else what the machine shows
 * ({@link deriveAudioCpus}: isolated cpus, the pinned threads of the sound server and plugin-hostd), else not known.
 * A conf that cannot be read is an `error`, never a guess.
 * PRE: `base` is the console API root; `confText` is qualify.conf or undefined; `derive` never throws.
 * POST: the cpus of the first source that has them (console, audio_cpus, derived), or `{}`; a conf that cannot be read is an `error` and no cpus.
 */
export async function learnAudioCpus(base: string, confText: string | undefined, fetcher: typeof fetch = fetch, derive: () => number[] | undefined = () => undefined): Promise<LearnedCpus> {
  if (typeof base !== "string") throw new TypeError("learnAudioCpus: the console's API root");
  const console = await consoleAudioCpus(base, fetcher);
  if (console !== undefined) return { cpus: console, source: "console" };
  // what the setting says is read, and said if it cannot be: the derivation still answers, the error stays said
  let error: string | undefined;
  if (confText !== undefined) {
    const conf = parseSyncConf(confText);
    if (!conf.ok) error = conf.error;
    else {
      const named = conf.values.get("audio_cpus");
      if (named !== undefined && named !== "") {
        const list = parseCpuList(named);
        if (list.ok) return { cpus: list.cpus, source: "audio_cpus" };
        error = `audio_cpus: ${list.error}`;
      }
    }
  }
  const derived = derive();
  const out: LearnedCpus = { ...(derived === undefined ? {} : { cpus: derived, source: "derived" as const }), ...(error === undefined ? {} : { error }) };
  ensure(out.cpus === undefined || out.cpus.length > 0, "learnAudioCpus: cpus, or none known");
  return out;
}

/** qualify.conf as the spool reads it: the file's text, or undefined when there is none (the defaults). */
export function readSpoolConf(path: string = SYNC_CONF): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * A writer of states, each said once: the same state said again is not written again, a different one is, and going
 * back to an earlier one after another was said writes it again (the runner's loop asks every 5 s).
 * PRE: `write` takes one line. POST: a function that writes `text` when `key` is not the last key said.
 */
export function sayOnce(write: (line: string) => void): (key: string, text: string) => void {
  if (typeof write !== "function") throw new TypeError("sayOnce: a writer of lines");
  let last: string | undefined;
  return (key, text) => {
    if (typeof key !== "string") throw new TypeError("sayOnce: a key");
    if (key === last) return;
    last = key;
    write(text);
    ensure(last === key, "sayOnce: the state said is the last one");
  };
}
