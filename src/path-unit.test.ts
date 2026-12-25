// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The path unit (#168): the generic package names the standard folders and no folder of one distribution; the
 * other folders plugin-hostd searches (--search-path, plugin-qualification#9) reach the unit through
 * packaging/systemd/plugin-qualify-sync-generator.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { searchPathClause } from "./hostd-search-path.support.js";
import { render, watchedFolders } from "../packaging/watch-lists.mjs";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const UNIT = readFileSync(join(PKG, "packaging", "systemd", "plugin-qualify-sync.path"), "utf8");
const GENERATOR = join(PKG, "packaging", "systemd", "plugin-qualify-sync-generator");

const scratch = mkdtempSync(join(tmpdir(), "path-unit-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const watched = (text: string): string[] => text.split("\n").filter((l) => l.startsWith("PathChanged=")).map((l) => l.slice("PathChanged=".length));

/**
 * Run the generator over a settings file, with a plugin-hostd stand-in that prints `lv2` and `clap` for --search-path
 * and records its arguments; the drop-in it wrote, or undefined when it wrote none.
 */
function generate(conf: string | undefined, lv2: readonly string[] = [], clap: readonly string[] = [], hostd = true): { status: number | null; watched?: string[]; argv?: string } {
  const dir = mkdtempSync(join(scratch, "g-"));
  const file = join(dir, "qualify.conf");
  if (conf !== undefined) writeFileSync(file, conf);
  const stand = join(dir, "plugin-hostd");
  writeFileSync(stand, `#!/bin/sh\necho "$*" > ${JSON.stringify(join(dir, "argv"))}\n${searchPathClause(lv2, clap)}\nexit 2\n`);
  chmodSync(stand, 0o755);
  const out = join(dir, "out");
  const r = spawnSync("sh", [GENERATOR, out], { encoding: "utf8", env: { PATH: process.env["PATH"]!, PLUGIN_QUALIFY_CONF: file, PLUGIN_HOSTD: hostd ? stand : join(dir, "none") } });
  const dropIn = join(out, "plugin-qualify-sync.path.d", "50-qualify-conf.conf");
  const argv = join(dir, "argv");
  return { status: r.status, ...(existsSync(dropIn) ? { watched: watched(readFileSync(dropIn, "utf8")) } : {}), ...(existsSync(argv) ? { argv: readFileSync(argv, "utf8").trim() } : {}) };
}

describe("plugin-qualify-sync.path", () => {
  it("the template names no folder; the build writes the declared system folders in, before Unit=", () => {
    expect(watched(UNIT), "the tree's unit types no folder").toEqual([]);
    const built = render(["--path-unit", join(PKG, "packaging", "systemd", "plugin-qualify-sync.path")]);
    expect(watched(built)).toEqual(watchedFolders());
    expect(built.indexOf("PathChanged=")).toBeLessThan(built.indexOf("Unit=plugin-qualify-sync.service"));
    expect(readFileSync(join(PKG, "packaging", "plugin-qualification.spec"), "utf8")).toContain("node packaging/watch-lists.mjs --path-unit packaging/systemd/plugin-qualify-sync.path > %{buildroot}%{_unitdir}/plugin-qualify-sync.path");
    expect(readFileSync(join(PKG, "debian", "rules"), "utf8")).toContain("node packaging/watch-lists.mjs --path-unit packaging/systemd/plugin-qualify-sync.path > debian/plugin-qualification.plugin-qualify-sync.path");
    expect(UNIT).not.toMatch(/zynthian/i);
  });

  it("sabotage: a template that types a folder, or has no Unit=, is refused; a domain that is not there stops the build", () => {
    const t = mkdtempSync(join(scratch, "tpl-"));
    writeFileSync(join(t, "typed.path"), `${UNIT.replace(/^Unit=/m, "PathChanged=/usr/lib/lv2\nUnit=")}`);
    expect(() => render(["--path-unit", join(t, "typed.path")])).toThrow(/must name no folder/);
    writeFileSync(join(t, "nounit.path"), UNIT.replace(/^Unit=.*$/m, ""));
    expect(() => render(["--path-unit", join(t, "nounit.path")])).toThrow(/Unit=/);
    expect(() => watchedFolders({ OMX_CONTRACT_PATH: join(t, "none") }, join(t, "not-installed"))).toThrow(/search-paths/);
  });
});

describe("the generator ships", () => {
  it("in the rpm and in the deb, in systemd's generator folder", () => {
    expect(readFileSync(join(PKG, "packaging", "plugin-qualification.spec"), "utf8")).toContain("%{_systemdgeneratordir}/plugin-qualify-sync-generator\n");
    expect(readFileSync(join(PKG, "debian", "rules"), "utf8")).toContain("/usr/lib/systemd/system-generators/plugin-qualify-sync-generator");
  });
});

describe("plugin-qualify-sync-generator", () => {
  it("writes the folders plugin-hostd --search-path prints, LV2 then CLAP, once each, in order", () => {
    const r = generate("", ["/opt/a", "/usr/lib/lv2", "/opt/b"], ["/opt/c", "/opt/a", "/opt/d"]);
    expect(r).toEqual({ status: 0, watched: ["/opt/a", "/usr/lib/lv2", "/opt/b", "/opt/c", "/opt/d"], argv: "--search-path" });
  });

  it("asks about hostd_conf when the settings file names it, and leaves out relative folders", () => {
    const r = generate("#hostd_conf /nope\nbudget_s 30\nhostd_conf /etc/omx/plugin-hostd.conf # the daemon's\n", ["relative/dir", "/ok"]);
    expect(r.argv).toBe("-c /etc/omx/plugin-hostd.conf --search-path");
    expect(r.watched).toEqual(["/ok"]);
  });

  it("writes nothing, and succeeds, with no settings file, no folder, or no plugin-hostd", () => {
    expect(generate(undefined).status).toBe(0);
    expect(generate(undefined).watched).toBeUndefined();
    expect(generate("", ["/opt/a"], [], false)).toEqual({ status: 0 });
  });
});
