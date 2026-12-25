// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * How a tool starts a host of its own that answers the mod-host protocol: the port it gives the host, and the wait until
 * the host listens there. A host that could not take its port, or was slow to start on a busy machine, reads exactly like
 * one that never started, and the plugin then gets no verdict; so the port is looked at first and the wait is by the clock.
 */
import { createConnection, createServer, type Socket } from "node:net";

import { ensure } from "./contract-check.js";

/** How long a host has to listen. One that ends sooner is not waited for. */
export const HOST_LISTEN_MS = 20000;

const CONNECT_EVERY_MS = 100;
/** Below the ports the kernel hands to outgoing connections (32768 and up), so none of those takes one meanwhile. */
const FIRST_PORT = 20000;
const PORT_PAIRS = 6000;
/** mod-host takes the port after its own for its feedback. */
const PORTS_OF_A_HOST = 2;

/**
 * Whether a port can be taken now.
 * PRE: `port` is a port number, 1 to 65535.
 * POST: true when nothing holds it on any address; the look holds it no longer on return.
 */
async function isFree(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("isFree: a port is a whole number from 1 to 65535");
  const s = createServer();
  const free = await new Promise<boolean>((resolve) => {
    s.once("error", () => resolve(false));
    s.listen(port, "0.0.0.0", () => s.close(() => resolve(true)));
  });
  ensure(!s.listening, "isFree: the look holds the port no longer");
  return free;
}

/**
 * A command port for a host about to be started, the port after it free as well.
 * PRE: `seed` is a whole number, 0 or more: two tools at once give different ones (their pids) and start at different pairs.
 * POST: an even port of the pairs above, free with the one after it when looked at; rejects when every pair is taken.
 */
export async function freeHostPort(seed: number = process.pid): Promise<number> {
  if (!Number.isInteger(seed) || seed < 0) throw new TypeError("freeHostPort: the seed is a whole number, 0 or more");
  for (let i = 0; i < PORT_PAIRS; i++) {
    const port = FIRST_PORT + PORTS_OF_A_HOST * ((seed + i) % PORT_PAIRS);
    if ((await isFree(port)) && (await isFree(port + 1))) {
      ensure(port >= FIRST_PORT && port + 1 < FIRST_PORT + PORTS_OF_A_HOST * PORT_PAIRS, "freeHostPort: the pair is in the range");
      return port;
    }
  }
  throw new Error("freeHostPort: every port for a host is taken");
}

/**
 * The connection to a host just started.
 * PRE: `port` is the one the host was given; `ended` says whether the host is gone; `waitMs` is more than 0.
 * POST: an open socket as soon as the host listens; `undefined` once it has ended, or when `waitMs` passed without it.
 */
export async function connectToHost(port: number, ended: () => boolean, waitMs: number = HOST_LISTEN_MS): Promise<Socket | undefined> {
  if (!(waitMs > 0)) throw new TypeError("connectToHost: the wait is more than 0");
  const until = Date.now() + waitMs;
  while (!ended() && Date.now() < until) {
    const socket = await new Promise<Socket | undefined>((resolve) => {
      const c = createConnection({ port, host: "127.0.0.1" }, () => resolve(c));
      c.on("error", () => resolve(undefined));
    });
    if (socket !== undefined) {
      ensure(socket.remotePort === port || socket.destroyed, "connectToHost: the socket is the host's");
      return socket;
    }
    await new Promise((r) => setTimeout(r, CONNECT_EVERY_MS));
  }
  return undefined;
}
