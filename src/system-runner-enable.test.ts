// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The system quick-check runner runs where the system plugin-hostd.service runs, with no step by hand (#153): on a
 * Zynthian the unit was installed and preset `disable`, so nobody answered a quick check and an unchecked plugin stayed
 * silent for ever. packaging/enable-system-runner.sh enables it once (first install, or the upgrade that brings it from
 * a package whose default was disabled) and the unit is WantedBy plugin-hostd.service, so on a desktop it never starts.
 *
 * Two arms. The script runs against stubs of systemctl and deb-systemd-helper (what it asks of them, per distribution,
 * per state). The unit and the preset go through the real `systemctl --root` of the machine (no running manager
 * needed): the symlink the package leaves, a mask kept, a `disable` kept.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(PKG, "packaging", "enable-system-runner.sh");
const UNIT = "plugin-qualify-spool-system.service";
const scratch = mkdtempSync(join(tmpdir(), "system-runner-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Opts { deb?: boolean; masked?: boolean; hostdActive?: boolean; systemd?: boolean; marker?: boolean; fail?: string }

/**
 * Run the script with stub systemctl (and deb-systemd-helper when `deb`) first on PATH.
 * PRE: none (every option is optional; unset means Fedora, unmasked, plugin-hostd stopped, systemd running, no marker).
 * POST: the script's exit status, stderr, the stub calls it made in order, and the marker's path (existing or not).
 */
function run(opts: Opts): { status: number | null; stderr: string; calls: string[]; marker: string } {
  const dir = mkdtempSync(join(scratch, "run-"));
  const bin = join(dir, "bin");
  const log = join(dir, "calls");
  const state = join(dir, "state");
  mkdirSync(bin);
  mkdirSync(state);
  const stub = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub(
    "systemctl",
    `case "$*" in
 "is-enabled ${UNIT}") ${opts.masked ? "echo masked; exit 1" : "echo disabled; exit 1"};;
 "-q is-active plugin-hostd.service") exit ${opts.hostdActive ? 0 : 3};;
 *) echo "systemctl $*" >> "${log}"; ${opts.fail === "systemctl" ? "exit 1" : "exit 0"};;
esac`,
  );
  if (opts.deb) stub("deb-systemd-helper", `echo "deb-systemd-helper $*" >> "${log}"\n${opts.fail === "deb-systemd-helper" ? "exit 1" : "exit 0"}`);
  const run = join(dir, "run-systemd");
  if (opts.systemd !== false) mkdirSync(run);
  if (opts.marker) writeFileSync(join(state, "system-runner-enabled"), "");
  // /usr/bin on PATH could hold a real deb-systemd-helper (a Debian host): the stubs dir leads, and a Fedora arm hides it
  if (!opts.deb) symlinkSync(execFileSync("sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).trim(), join(bin, "mkdir"));
  const path = opts.deb ? `${bin}:/usr/bin:/bin` : bin;
  const r = spawnSync("/bin/sh", [SCRIPT], { encoding: "utf8", env: { PATH: path, PLUGIN_QUALIFY_SYSTEMD_RUN: run, PLUGIN_QUALIFY_STATE_DIR: state } });
  return { status: r.status, stderr: r.stderr, marker: join(state, "system-runner-enabled"), calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

describe("enable-system-runner.sh", () => {
  it("Fedora: presets the unit, leaves the marker, and starts it where the system plugin-hostd runs", () => {
    const r = run({ hostdActive: true });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([`systemctl preset ${UNIT}`, `systemctl start --no-block ${UNIT}`]);
    expect(existsSync(r.marker)).toBe(true);
  });

  it("Debian: enables it through deb-systemd-helper, as the package does for the user unit", () => {
    const r = run({ deb: true, hostdActive: true });
    expect(r.calls).toEqual([`deb-systemd-helper enable ${UNIT}`, `systemctl start --no-block ${UNIT}`]);
    expect(existsSync(r.marker)).toBe(true);
  });

  it("enables but does not start it where the system plugin-hostd does not run (a desktop), or without systemd", () => {
    expect(run({ hostdActive: false }).calls).toEqual([`systemctl preset ${UNIT}`]);
    expect(run({ hostdActive: true, systemd: false }).calls).toEqual([`systemctl preset ${UNIT}`]);
  });

  it("an administrator's mask is kept: nothing is enabled or started, and the choice is not asked again", () => {
    const r = run({ masked: true, hostdActive: true, deb: true });
    expect(r.calls).toEqual([]);
    expect(existsSync(r.marker)).toBe(true);
  });

  it("enables once: with the marker present (a later upgrade, after an administrator's disable) it does nothing", () => {
    for (const deb of [false, true]) expect(run({ marker: true, hostdActive: true, deb }).calls).toEqual([]);
  });

  it("a failed enable never fails the transaction, leaves no marker, and says so", () => {
    const r = run({ deb: true, fail: "deb-systemd-helper" });
    expect(r.status).toBe(0);
    expect(existsSync(r.marker)).toBe(false);
    expect(r.stderr).toContain(`could not enable ${UNIT}`);
  });

  it("a failed start never fails the transaction", () => {
    const r = run({ hostdActive: true, fail: "systemctl" });
    expect(r.status).toBe(0);
  });
});

describe.skipIf(spawnSync("systemctl", ["--version"]).error !== undefined)("the unit and preset through the real systemctl --root", () => {
  /**
 * A root holding the unit and the system preset exactly as the packages install them.
 * PRE: none. POST: a fresh directory under the scratch, with the unit and the preset copied from packaging/ and /etc/systemd/system empty.
 */
  function root(): string {
    const r = mkdtempSync(join(scratch, "root-"));
    mkdirSync(join(r, "usr/lib/systemd/system"), { recursive: true });
    mkdirSync(join(r, "usr/lib/systemd/system-preset"), { recursive: true });
    mkdirSync(join(r, "etc/systemd/system"), { recursive: true });
    cpSync(join(PKG, "packaging/systemd", UNIT), join(r, "usr/lib/systemd/system", UNIT));
    cpSync(join(PKG, "packaging/systemd/80-plugin-qualify.preset"), join(r, "usr/lib/systemd/system-preset/80-plugin-qualify.preset"));
    return r;
  }
  const ctl = (r: string, ...a: string[]) => spawnSync("systemctl", [`--root=${r}`, ...a], { encoding: "utf8" });
  const wants = (r: string): string => join(r, "etc/systemd/system/plugin-hostd.service.wants", UNIT);

  it("preset enables it as a want of plugin-hostd.service, in no target of its own", () => {
    const r = root();
    ctl(r, "preset", UNIT);
    expect(readlinkSync(wants(r))).toBe(`/usr/lib/systemd/system/${UNIT}`);
    expect(existsSync(join(r, "etc/systemd/system/multi-user.target.wants", UNIT))).toBe(false);
    expect(ctl(r, "is-enabled", UNIT).stdout.trim()).toBe("enabled");
  });

  it("a mask survives the preset", () => {
    const r = root();
    ctl(r, "mask", UNIT);
    ctl(r, "preset", UNIT);
    expect(readlinkSync(join(r, "etc/systemd/system", UNIT))).toBe("/dev/null");
    expect(existsSync(wants(r))).toBe(false);
  });

  it("an administrator's disable is not undone by a second preset of a package that sees its marker (the script does not run it)", () => {
    const r = root();
    ctl(r, "preset", UNIT);
    ctl(r, "disable", UNIT);
    expect(existsSync(wants(r)) || lstatSync(wants(r), { throwIfNoEntry: false }) !== undefined).toBe(false);
    expect(readFileSync(SCRIPT, "utf8")).toContain('[ -e "$marker" ] && exit 0');
  });
});
