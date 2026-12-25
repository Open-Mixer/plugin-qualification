// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * One step at a time on the private JACK servers of a user (plugin-qualification#315).
 *
 * JACK names the socket a client listens on after the client and the user, `/dev/shm/jack_<client>_<uid>_<n>`, and not after
 * its server. The steps host their plugin as `effect_0`, so two of them, each on a private server of its own, take each
 * other's socket when they open that client at the same moment, and one of the two cannot open it. The lock is the kernel's
 * (`flock`, util-linux), so it is free as soon as its holder is gone, however it went.
 */
import { join } from "node:path";

import { ensure } from "./contract-check.js";

/** The exit status of a command that never got the lock: nothing was run. */
export const LOCK_BUSY_EXIT = 75;

/** How long a step waits for the ones before it, in milliseconds: longer than the longest of them may take (the pool step). */
const LOCK_WAIT_MS = 300000;

/** The lock's file, beside the sockets it guards and named, as they are, after the user: every service of that user meets at it, whatever its environment. */
const LOCK_PATH = join("/dev/shm", `plugin-qualify-private-server-${String(process.getuid?.() ?? 0)}.lock`);

/**
 * `command` as it is spawned to have the private servers to itself.
 * PRE: `command` is a program, `runMs` is how long it may take itself and the wait is not negative; anything else is a throw.
 * POST: the command to spawn in its place, which becomes `command` once it has the lock (the same process, so a kill reaches
 * it) or ends with {@link LOCK_BUSY_EXIT}, and the spawn's timeout: `runMs` and the longest wait.
 */
export function onPrivateServer(command: string, args: readonly string[], runMs: number, options: { readonly lock?: string; readonly waitMs?: number } = {}): { readonly command: string; readonly args: string[]; readonly timeout: number } {
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  if (command === "" || !(runMs > 0) || !(waitMs >= 0)) throw new TypeError("onPrivateServer: a program, the time it may take and a wait that is not negative are given");
  const step = {
    command: "flock",
    args: ["--no-fork", "--wait", String(waitMs / 1000), "--conflict-exit-code", String(LOCK_BUSY_EXIT), options.lock ?? LOCK_PATH, command, ...args],
    timeout: waitMs + runMs,
  };
  ensure(step.args.at(-1 - args.length) === command && step.timeout >= runMs, "onPrivateServer: the command is run as given, with all of its own time");
  return step;
}
