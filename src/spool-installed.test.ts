// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Every command package.json declares is a command of both packages (#221): plugin-qualify-spool, the runner that
 * answers plugin-hostd's quick-check spool (R-112), was in the module and nowhere else, so on a packaged machine the
 * quick check never ran. Each `bin` entry is linked into /usr/bin by packaging/build.sh (the RPM and the DEB both
 * install through it), has its manual page installed beside it, and is listed in the spec's %files; the spool has a
 * user unit (plugin-hostd runs as the console's user, and the spool is under that user's state directory), installed
 * by both packages at mode 0644 (the install line sets it, the spec's %files restates it) and enabled by the user preset.
 * packaging/check-installed.sh holds the same on the installed package.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string): string => readFileSync(join(PKG, path), "utf8");
/**
 * The lines of a package script or spec that enable `unit`: an enable, a systemd_post or a systemd_preun naming it, read
 * from what runs (a spec's %changelog and every comment line left out: words about the unit enable nothing).
 */
function enablingLines(text: string, unit: string): string[] {
  const running = text.split(/^%changelog\b/m)[0]!;
  return running
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .filter((l) => /enable|systemd_post|systemd_preun/.test(l) && l.includes(unit));
}

const BIN = Object.keys((JSON.parse(read("package.json")) as { bin: Record<string, string> }).bin);
const UNIT = "plugin-qualify-spool.service";

describe("every package.json command is a command of both packages", () => {
  it("package.json declares the spool", () => {
    expect(BIN).toContain("plugin-qualify-spool");
  });

  it.each(BIN)("%s: build.sh links it into /usr/bin and installs its manual page", (cmd) => {
    const build = read("packaging/build.sh");
    const loop = /for cmd in ([^;]+); do\n\s*ln -sfn/.exec(build)?.[1]?.split(/\s+/) ?? [];
    expect(loop).toContain(cmd);
    expect(build).toMatch(new RegExp(`packaging/${cmd}\\.1\\b`));
    expect(read(`packaging/${cmd}.1`)).toMatch(new RegExp(`^\\.TH ${cmd.toUpperCase()} 1 `, "m"));
  });

  it.each(BIN)("%s: the spec's file list names the command and its page", (cmd) => {
    const spec = read("packaging/plugin-qualification.spec");
    expect(spec).toContain(`\n%{_bindir}/${cmd}\n`);
    expect(spec).toContain(`\n%{_mandir}/man1/${cmd}.1*\n`);
  });
});

describe("the spool runs as a user service", () => {
  it("runs the installed command through node, and is restarted when it stops", () => {
    const unit = read(`packaging/systemd/${UNIT}`);
    expect(unit).toMatch(/^ExecStart=\/usr\/bin\/node \/usr\/bin\/plugin-qualify-spool$/m);
    expect(unit).toMatch(/^Restart=on-failure$/m);
    expect(unit).toMatch(/^WantedBy=default\.target$/m);
  });

  it("an out-of-memory kill of one check does not stop the user runner either", () => {
    expect(read(`packaging/systemd/${UNIT}`)).toMatch(/^OOMPolicy=continue$/m);
  });

  it("the RPM installs it at 0644 into the user unit directory, restates the mode, and presets it", () => {
    const spec = read("packaging/plugin-qualification.spec");
    expect(spec).toMatch(new RegExp(`install -D -m 0644 packaging/systemd/${UNIT} %\\{buildroot\\}%\\{_userunitdir\\}/${UNIT}`));
    expect(spec).toContain(`\n%attr(0644,root,root) %{_userunitdir}/${UNIT}\n`);
    expect(spec).toContain(`%systemd_user_post ${UNIT}`);
    expect(spec).toContain(`%systemd_user_preun ${UNIT}`);
    expect(spec).toContain("\n%attr(0644,root,root) %{_userpresetdir}/80-plugin-qualify.preset\n");
  });

  it("the DEB installs it at 0644 into /usr/lib/systemd/user and enables it for every user", () => {
    const rules = read("debian/rules");
    expect(rules).toContain(`install -D -m 0644 packaging/systemd/${UNIT} $(CURDIR)/debian/plugin-qualification/usr/lib/systemd/user/${UNIT}`);
    expect(rules).toContain("$(CURDIR)/debian/plugin-qualification/usr/lib/systemd/user-preset/80-plugin-qualify.preset");
    expect(read("debian/plugin-qualification.postinst")).toContain(`deb-systemd-helper --user enable ${UNIT}`);
    expect(read("debian/plugin-qualification.postrm")).toContain(`deb-systemd-helper --user purge ${UNIT}`);
  });

  it("the user preset enables it", () => {
    expect(read("packaging/systemd/80-plugin-qualify-user.preset")).toMatch(new RegExp(`^enable ${UNIT.replace(".", "\\.")}$`, "m"));
  });

  it("check-installed.sh holds the installed command and unit", () => {
    const check = read("packaging/check-installed.sh");
    expect(check).toContain("plugin-qualify-spool");
    expect(check).toContain(UNIT);
  });
});

describe("the spool also has a system unit, enabled where the system plugin-hostd runs (#241, #153)", () => {
  const SYS = "plugin-qualify-spool-system.service";
  const sys = (): string => read(`packaging/systemd/${SYS}`);

  it("runs the same command as root's system service, wanted by plugin-hostd.service and by nothing else", () => {
    expect(sys()).toMatch(/^ExecStart=\/usr\/bin\/node \/usr\/bin\/plugin-qualify-spool$/m);
    expect(sys().match(/^WantedBy=.*$/gm)).toEqual(["WantedBy=plugin-hostd.service"]);
  });

  it("the DEB says why to lintian, which warns of a WantedBy that is no target and fails the release build on it", () => {
    const wanted = sys().match(/^WantedBy=(.*)$/m)![1];
    expect(read("debian/plugin-qualification.lintian-overrides").split("\n")).toContain(
      `plugin-qualification: systemd-service-file-refers-to-unusual-wantedby-target ${wanted} [usr/lib/systemd/system/${SYS}]`,
    );
  });

  it("the RPM installs and lists it in the system unit directory, at 0644", () => {
    const spec = read("packaging/plugin-qualification.spec");
    expect(spec).toMatch(new RegExp(`install -m 0644 packaging/systemd/${SYS} %\\{buildroot\\}%\\{_unitdir\\}/`));
    expect(spec).toContain(`\n%attr(0644,root,root) %{_unitdir}/${SYS}\n`);
  });

  it("the DEB installs it at 0644 into /usr/lib/systemd/system", () => {
    expect(read("debian/rules")).toContain(`install -D -m 0644 packaging/systemd/${SYS} $(CURDIR)/debian/plugin-qualification/usr/lib/systemd/system/${SYS}`);
  });

  it("an out-of-memory kill of one check does not stop the runner, and no MemoryHigh stalls a check before the kill", () => {
    expect(sys()).toMatch(/^OOMPolicy=continue$/m);
    expect(sys()).toMatch(/^MemoryMax=1000M$/m);
    expect(sys()).not.toMatch(/^MemoryHigh=/m);
  });

  it("the preset enables it, and the user preset does not name it", () => {
    expect(read("packaging/systemd/80-plugin-qualify.preset")).toMatch(new RegExp(`^enable ${SYS.replace(/\./g, "\\.")}$`, "m"));
    expect(read("packaging/systemd/80-plugin-qualify.preset")).not.toMatch(/^disable /m);
    expect(read("packaging/systemd/80-plugin-qualify-user.preset")).not.toContain("system");
  });

  it("both packages install the enabling script, run it after the units are in place, and clean up with the package", () => {
    const spec = read("packaging/plugin-qualification.spec");
    expect(spec).toContain("install -m 0755 packaging/enable-system-runner.sh %{buildroot}%{_libexecdir}/%{tool}/enable-system-runner");
    expect(spec).toMatch(/%posttrans[\s\S]*\nfi\n[^\n]*\n%\{_libexecdir\}\/%\{tool\}\/enable-system-runner \|\| :\n/);
    expect(spec).toContain(`%systemd_preun ${SYS}`);
    expect(spec).toContain(`%systemd_postun_with_restart ${SYS}`);
    expect(sys()).toMatch(/^PartOf=plugin-hostd\.service$/m);
    expect(read("debian/plugin-qualification.postinst")).toMatch(/deb-systemd-invoke try-restart plugin-qualify-spool-system\.service/);
    expect(spec).toContain("\n%{_libexecdir}/%{tool}/enable-system-runner\n");
    expect(read("debian/rules")).toContain("packaging/enable-system-runner.sh $(CURDIR)/debian/plugin-qualification/usr/lib/plugin-qualify/enable-system-runner");
    const post = read("debian/plugin-qualification.postinst");
    expect(post.indexOf("daemon-reload")).toBeGreaterThan(-1);
    expect(post.indexOf("/usr/lib/plugin-qualify/enable-system-runner")).toBeGreaterThan(post.indexOf("daemon-reload"));
    expect(read("debian/plugin-qualification.postrm")).toContain(`deb-systemd-helper purge ${SYS}`);
  });

  it("what enables a unit is a scriptlet's command, not the changelog's or a comment's words about it", () => {
    const spec = (post: string): string =>
      `# ${SYS}: installed, not enabled\n%post\n${post}\n%files\n%{_unitdir}/${SYS}\n%changelog\n* Thu Dec 03 2026 P <p@x> - 0.23.7-1\n- ${SYS} shipped, installed and not enabled\n`;
    expect(enablingLines(spec("%systemd_post plugin-qualify-sync.timer"), SYS)).toEqual([]);
    expect(enablingLines(spec(`systemctl enable ${SYS} || :`), SYS)).toEqual([`systemctl enable ${SYS} || :`]);
    expect(enablingLines(spec(`%systemd_post ${SYS}`), SYS)).toEqual([`%systemd_post ${SYS}`]);
    expect(enablingLines(`#!/bin/sh\n# do not enable ${SYS}\ndeb-systemd-helper enable ${SYS}\n`, SYS)).toEqual([`deb-systemd-helper enable ${SYS}`]);
  });

  it("the two units are not both able to hold the spool: both accept the held exit, the runner takes the lock", () => {
    for (const f of [UNIT, SYS]) {
      expect(read(`packaging/systemd/${f}`)).toMatch(/^SuccessExitStatus=75$/m);
      expect(read(`packaging/systemd/${f}`)).toMatch(/^RestartPreventExitStatus=75$/m);
    }
    expect(read("bin/plugin-qualify-spool.mjs")).toContain("acquireSpoolLock(cfg.spoolDir)");
  });

  it("systemd-analyze accepts it", () => {
    // verified from a directory of its own: systemd-analyze reads the unit's neighbours too, and packaging/systemd holds
    // plugin-qualify-sync.path, a stub the build writes in full (a verdict on that file is not this unit's)
    const dir = mkdtempSync(join(tmpdir(), "spool-unit-"));
    copyFileSync(join(PKG, `packaging/systemd/${SYS}`), join(dir, SYS));
    const r = spawnSync("systemd-analyze", ["verify", join(dir, SYS)], { encoding: "utf8" });
    rmSync(dir, { recursive: true, force: true });
    if (r.error) return; // no systemd-analyze on this machine
    // the unit's own ExecStart lives in the installed package, not here: only a missing executable or an uninstalled man page is tolerated
    const bad = `${r.stdout}${r.stderr}`.split("\n").filter((l) => l.trim() && !/Command \/usr\/bin\/(node|plugin-qualify-spool) is not executable|Failed to prepare filename|Unit .* not found|Cannot find|Can't show plugin-qualify-spool|'\(man\)' failed/.test(l));
    expect(bad).toEqual([]);
  });

  it("the man page says the package enables it where plugin-hostd.service runs, and no text says an integrator does", () => {
    const man = read("packaging/plugin-qualify-spool.1");
    expect(man).toContain("plugin\\-qualify\\-spool\\-system.service");
    expect(man).toContain("wanted by \\fBplugin\\-hostd.service");
    for (const f of ["packaging/plugin-qualify-spool.1", `packaging/systemd/${SYS}`, "packaging/plugin-qualification.spec", "packaging/systemd/80-plugin-qualify.preset"]) {
      expect(read(f).split(/^%changelog\b/m)[0]).not.toMatch(/integrator enables|not enabled/);
    }
  });
});
