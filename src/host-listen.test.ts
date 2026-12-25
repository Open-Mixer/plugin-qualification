// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { connectToHost, freeHostPort } from "./host-listen.js";

const TOOLS = join(dirname(fileURLToPath(import.meta.url)), "..", "tools");
const open: Server[] = [];
const hold = (port: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const s = createServer((c) => c.destroy());
    open.push(s);
    s.once("error", reject);
    s.listen(port, "127.0.0.1", () => resolve());
  });
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(r))));
});

describe("freeHostPort", () => {
  it("passes over a pair whose first or second port is taken", async () => {
    const first = await freeHostPort(100);
    await hold(first);
    const second = await freeHostPort(100);
    expect(second).toBeGreaterThan(first);
    await hold(second + 1);
    expect(await freeHostPort(100)).toBeGreaterThan(second);
  });
  it("gives two tools started one after the other pairs that do not overlap, below the kernel's own ports", async () => {
    const [a, b] = [await freeHostPort(5998), await freeHostPort(5999)];
    expect(Math.abs(a - b)).toBeGreaterThanOrEqual(2);
    expect(Math.max(a, b) + 1).toBeLessThan(32768);
  });
  it("refuses a seed that is no whole number", async () => expect(freeHostPort(-1)).rejects.toThrow(TypeError));
});

describe("connectToHost", () => {
  it("connects to a host that listens late", async () => {
    const port = await freeHostPort(200);
    setTimeout(() => void hold(port), 400);
    const socket = await connectToHost(port, () => false);
    expect(socket).toBeDefined();
    socket?.destroy();
  });
  it("takes no answer from the port of a host that has ended: another program holds it", async () => {
    const port = await freeHostPort(300);
    await hold(port);
    expect(await connectToHost(port, () => true)).toBeUndefined();
  });
  it("gives up when the wait has passed", async () => expect(await connectToHost(await freeHostPort(400), () => false, 250)).toBeUndefined());
  it("refuses a wait of nothing", async () => expect(connectToHost(1, () => false, 0)).rejects.toThrow(TypeError));
});

describe("the tools that start a host", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-listen-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const stand = join(dir, "mod-host");
  writeFileSync(
    stand,
    `#!${process.execPath}
const port = Number(process.argv[process.argv.indexOf("-p") + 1]);
const listen = () => require("node:net").createServer((c) => c.on("data", () => c.write("resp 0\\0"))).listen(port, "127.0.0.1");
setTimeout(listen, Number(process.env.STAND_IN_LATE_MS));
`,
  );
  chmodSync(stand, 0o755);
  // loaded into the tool before it starts: the pair it would look at first is held
  const taken = join(dir, "taken.mjs");
  writeFileSync(
    taken,
    `import { createServer } from "node:net";
import { freeHostPort } from ${JSON.stringify(new URL("../dist/host-listen.js", import.meta.url).href)};
const port = await freeHostPort();
await new Promise((r) => createServer((c) => c.destroy()).listen(port, "127.0.0.1", r).unref());
`,
  );
  const admit = (lateMs: number, ...node: string[]): unknown =>
    JSON.parse(spawnSync(process.execPath, [...node, join(TOOLS, "mod-host-admit.mjs"), "urn:x"], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}`, STAND_IN_LATE_MS: String(lateMs) } }).stdout);
  const ADMITTED = { installed: true, steps: [{ cmd: "add", resp: 0 }, { cmd: "remove", resp: 0 }] };

  it("mod-host-admit admits under a host that takes 6 s to listen", () => expect(admit(6000)).toEqual(ADMITTED));
  it("mod-host-admit admits when its first port is taken", () => expect(admit(0, "--import", taken)).toEqual(ADMITTED));
  it("no tool works out a host's port or connects by itself", () => {
    const own = readdirSync(TOOLS).filter((f) => f.endsWith(".mjs") && /process\.pid %|createConnection/.test(readFileSync(join(TOOLS, f), "utf8")));
    expect(own).toEqual([]);
  });
});
