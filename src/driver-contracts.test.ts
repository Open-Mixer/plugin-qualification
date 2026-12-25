// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The tools that start a host of the mod-host protocol hold their contracts: a wrong call is refused by name, and however
 * the tool ends, the host it started is gone.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { COMPARE_HOSTS } from "./compare.js";

const TOOLS = join(dirname(fileURLToPath(import.meta.url)), "..", "tools");
const dir = mkdtempSync(join(tmpdir(), "driver-contracts-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const program = (name: string, body: string): string => {
  const file = join(dir, name);
  writeFileSync(file, `#!${process.execPath}\n${body}`);
  chmodSync(file, 0o755);
  return file;
};
/** A host that listens on its port and refuses every command. */
const HOST = `const port = Number(process.argv[process.argv.indexOf("-p") + 1]);
require("node:net").createServer((c) => c.on("data", () => c.write("resp -102\\0"))).listen(port, "127.0.0.1");
`;
const SOCKET_HOSTS = COMPARE_HOSTS.filter((h) => h !== "jalv");
for (const h of SOCKET_HOSTS) program(h, HOST);
const NO_PORTS = program("jack_compare", `process.stdout.write("[]");\n`);

/** The processes whose environment names `mark`: what a run started and has not ended. One that is killed has none. */
const startedUnder = (mark: string): string[] =>
  readdirSync("/proc").filter((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8").includes(mark);
    } catch {
      return false; // gone meanwhile, or another user's
    }
  });
/** The same once the killed ones have had their time to go, however busy the machine is. */
async function leftUnder(mark: string): Promise<string[]> {
  const until = Date.now() + 10000;
  while (startedUnder(mark).length > 0 && Date.now() < until) await sleep(50);
  return startedUnder(mark);
}
/** Runs a tool with the stand-in hosts first on its path, in a temporary directory of its own, which marks what it starts. */
async function run(tool: string, args: readonly string[], env: Record<string, string> = {}) {
  const tmp = mkdtempSync(join(dir, "tmp-"));
  const r = spawnSync(process.execPath, [join(TOOLS, tool), ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env["PATH"] ?? ""}`, TMPDIR: tmp, OMX_JACK_COMPARE: NO_PORTS, ...env },
  });
  return { r, processes: await leftUnder(tmp), left: readdirSync(tmp) };
}
const compare = async (host: string) => {
  const workdir = mkdtempSync(join(dir, "work-"));
  const out = await run("compare-host.mjs", [host, "urn:x", JSON.stringify({ workdir, server: "none", timeoutMs: 5000 })]);
  return { ...out, seen: JSON.parse(out.r.stdout) as Record<string, unknown> };
};

describe("a wrong call is refused by name, and leaves no host and no directory", () => {
  it.each([
    ["pool-step.mjs", ["urn:x", "100"], {}, "a signal tool and a window"],
    ["pool-step.mjs", ["urn:x", "0"], { OMX_ISOLATED_SIGNAL: "/bin/true" }, "a signal tool and a window"],
    ["mod-host-admit.mjs", [], {}, "a plugin is named"],
  ])("%s %j", async (tool, args, env, said) => {
    const { r, processes, left } = await run(tool, args, { OMX_ISOLATED_SIGNAL: "", ...env });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(said);
    expect(r.stdout).toBe("");
    expect(processes).toEqual([]);
    expect(left).toEqual([]);
  });
  it("compare-host.mjs says that a program is no host of the protocol, and starts nothing", async () => {
    const { seen, processes } = await compare("carla");
    expect(seen).toMatchObject({ started: false, problem: expect.stringContaining("carla is no host of the mod-host protocol") as string });
    expect(processes).toEqual([]);
  });
});

describe("compare-host.mjs", () => {
  it.each(SOCKET_HOSTS)("drives %s, and a plugin it refuses leaves its load and its cycles", async (host) => {
    const { seen, processes } = await compare(host);
    expect(seen).toMatchObject({ started: true, load: { ok: false, resp: -102 }, cycles: { done: 0, failedAt: "add" } });
    expect(processes).toEqual([]);
  });
});
