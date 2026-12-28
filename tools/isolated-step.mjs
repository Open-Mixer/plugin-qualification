#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
// One isolated step (plugin-qualification#249): a plugin-hostd of its own on the JACK server the environment names, the plugin
// added alone and accepted (pin_accept: it has no verdict yet), worker_list read, a sine through it for a window, and worker_list read again. Prints one JSON line for
// src/qualify-isolated.ts to judge. A host that never listened says started: false: nothing was learned about the plugin.
import "../dist/qualification-cli-start.js";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ensure } from "../dist/contract-check.js";
import { connectToHost, freeHostPort } from "../dist/host-listen.js";
import { pinWord } from "../dist/pins-file.js";
import { ALREADY_REFUSED } from "../dist/qualify-isolated.js";

const [uri, windowMsWord] = process.argv.slice(2);
const windowMs = Number(windowMsWord);
const signalTool = process.env.OMX_ISOLATED_SIGNAL;
const hostd = process.env.PLUGIN_HOSTD ?? "plugin-hostd";
const port = await freeHostPort();
// the sync gives each command its budget: a plugin that hangs in add ends there
const COMMAND_MS = Number(process.env.OMX_ADMIT_STEP_MS ?? 0) || 30000;
const INSTANCE = 0;
const CLOCK_TICKS = 100;
const WORKER_SPAWN = -503;
/** The worker could not open its JACK client. */
const JACK_CLIENT = -201;
/** The answers that say nothing of the plugin: the next pass tries it again. */
const HOST_SHORT = new Map([[WORKER_SPAWN, "no worker came up"], [JACK_CLIENT, "no JACK client could be opened"]]);

const state = mkdtempSync(join(tmpdir(), "plugin-qualify-isolated-"));
// the daemon says why it refused a plugin on stderr only: kept, so a refused add carries that reason into the record
const hostLog = join(state, "plugin-hostd.stderr");
const hostLogFd = openSync(hostLog, "a");
const host = spawn(hostd, ["-n", "-p", String(port)], { stdio: ["ignore", "ignore", hostLogFd], detached: true, env: { ...process.env, XDG_STATE_HOME: state } });
closeSync(hostLogFd);
let ended = false;
host.on("exit", () => (ended = true));
host.on("error", () => (ended = true));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function commander(sock) {
  let buffer = "";
  let closed = false;
  sock.on("data", (d) => (buffer += d.toString()));
  sock.on("close", () => (closed = true));
  sock.on("error", () => (closed = true));
  return async (line) => {
    buffer = "";
    sock.write(`${line}\0`);
    const until = Date.now() + COMMAND_MS;
    while (Date.now() < until && !closed) {
      const m = /resp (-?\d+)([^\0]*)\0?/.exec(buffer);
      if (m !== null && buffer.includes("\0")) return { code: Number(m[1]), rest: m[2].trim() };
      await sleep(20);
    }
    return undefined;
  };
}

/** `<worker>:<pid>:<format>:<state>:<core>:<pool>:<place>:<i>,<i>,...` per worker. */
const workersOf = (answer) =>
  (answer?.rest ?? "").split(/\s+/).filter(Boolean).map((w) => {
    const f = w.split(":");
    return { pid: Number(f[1]), instances: (f[7] ?? "").split(",").filter(Boolean) };
  });

function cpuTicks(pid) {
  try {
    const after = readFileSync(`/proc/${String(pid)}/stat`, "utf8").replace(/^.*\) /, "").split(" ");
    return Number(after[11]) + Number(after[12]);
  } catch {
    return undefined;
  }
}

/** The last thing the daemon said of `uri` beyond its having no pin yet (first-use learns one at add): "" when nothing. */
function daemonReason() {
  let text = "";
  try {
    text = readFileSync(hostLog, "utf8");
  } catch {
    return "";
  }
  const prefix = `plugin-hostd: ${uri}: `;
  const said = text.split("\n").filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length).trim()).filter((l) => l !== "" && l !== "no pin");
  return said.at(-1) ?? "";
}

/**
 * The step: the plugin added, accepted, heard for the window and removed.
 * PRE: the daemon was started, and the environment names the JACK server and the signal tool.
 * POST: the facts src/qualify-isolated.ts judges: `started: false` when nothing was learned about the plugin, else what
 * was seen of it.
 */
async function main() {
  const sock = await connectToHost(port, () => ended);
  if (sock === undefined) return { started: false, problem: `${hostd} did not listen` };
  const send = commander(sock);
  /** Why the step ends at this answer of `verb`, or `undefined` when it goes on. */
  const refusal = (verb, answer) => {
    const short = HOST_SHORT.get(answer?.code);
    if (short !== undefined) return { started: false, problem: `${short}: ${verb} answered ${String(answer.code)}` };
    if (answer !== undefined && answer.code >= 0) return undefined;
    const why = daemonReason() || (answer?.rest ?? "");
    const answered = answer === undefined ? `the host gave no answer to ${verb}` : `${verb} answered ${String(answer.code)}`;
    return { started: true, added: false, problem: why === "" ? answered : `${answered}: ${why}` };
  };
  const add = () => send(`add ${pinWord(uri)} ${String(INSTANCE)}`);
  const first = await add();
  // a plugin refused by an earlier pass is refused here too, by the verdict this step is about to replace: pin_accept
  // below lifts it for this run, and what the plugin then does is the answer
  const notAdded = first?.code === ALREADY_REFUSED ? undefined : refusal("add", first);
  if (notAdded !== undefined) return notAdded;
  // a plugin with no verdict is bypassed after its add, held by no worker (plugin-hostd 0.22.1, R-112) until a verdict
  // lands or pin_accept takes it as it is: this step is what gives the verdict, so it accepts the plugin, which then runs
  // alone in a worker of its own, the isolation the step measures
  const notAccepted = refusal("pin_accept", await send(`pin_accept ${pinWord(uri)}`));
  if (notAccepted !== undefined) return notAccepted;
  let before = workersOf(await send("worker_list"));
  if (before.length === 0) {
    // pin_accept adds the plugin again by itself, and a daemon may answer 0 though that add was refused (#315). Accepted
    // now, the plugin is added as any other: this add's answer is the reason, or the plugin runs
    await send(`remove ${String(INSTANCE)}`);
    const refused = refusal("add", await add());
    if (refused !== undefined) return refused;
    before = workersOf(await send("worker_list"));
  }
  const worker = before[0];
  const ticksBefore = worker === undefined ? undefined : cpuTicks(worker.pid);
  const signal = spawnSync(signalTool, [`effect_${String(INSTANCE)}`, String(windowMs)], { encoding: "utf8", timeout: windowMs + 15000, killSignal: "SIGKILL" });
  const ticksAfter = worker === undefined ? undefined : cpuTicks(worker.pid);
  const after = workersOf(await send("worker_list"));
  // the instance is removed before the host is killed: a worker killed in the middle of a cycle leaves the private JACK
  // server waiting on its client, and the server's stop took 6 s more for it (plugin-hostd 0.22.2, omx-clap-host 0.36.0)
  await send(`remove ${String(INSTANCE)}`);
  sock.destroy();
  const alive = after.length > 0 && after[0].pid === worker?.pid && ticksAfter !== undefined;
  if (signal.error !== undefined || signal.status !== 0) {
    if (signal.status === 2 && alive) return { started: false, problem: `isolated_signal: ${signal.stderr.trim()}` };
    return { started: true, added: true, alive, workers: before.length, instancesInWorker: worker?.instances.length ?? 0, problem: signal.stderr?.trim() };
  }
  const heard = JSON.parse(signal.stdout);
  ensure(typeof heard.finite === "boolean" && typeof heard.silent === "boolean", "isolated-step: the signal tool says what it heard");
  return {
    started: true,
    added: true,
    alive,
    workers: before.length,
    instancesInWorker: worker?.instances.length ?? 0,
    latencyFrames: heard.latencyFrames,
    xruns: heard.xruns,
    finite: heard.finite,
    silent: heard.silent,
    midiInputsLinked: heard.midiInputsLinked,
    ...(ticksBefore === undefined || ticksAfter === undefined ? {} : { cpuPercent: ((ticksAfter - ticksBefore) * 100000) / CLOCK_TICKS / windowMs }),
  };
}

const result = await main();
try {
  process.kill(-host.pid, "SIGKILL");
} catch {
  // the host went on its own
}
rmSync(state, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
