// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The release's install check (packaging/check-installed.sh) finds the installed files by asking the package manager for a
 * package's list, `rpm -ql <name>` and `dpkg -L <name>`. Each name it asks for is a package this tree builds: the spec's
 * `Name:` or a `%package -n`, a debian/control `Package:`. The naming standard (4b26420) renamed the package
 * plugin-qualify to plugin-qualification and left the check asking for plugin-qualify: rpm and dpkg list no package of
 * that name (rpm -ql reads names, never a Provides), so on Fedora 45 and trixie the check stopped at "the package installs
 * no clap-qualify" with clap-qualify installed.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** The packages the spec builds: its Name and each `%package -n`, a bare `%package x` being `<Name>-x`. */
function specPackages(spec: string): string[] {
  const name = /^Name:\s*(\S+)\s*$/m.exec(spec)?.[1];
  if (name === undefined) throw new Error('the spec has no Name');
  const subs = [...spec.matchAll(/^%package\s+(-n\s+)?(\S+)\s*$/gm)].map((m) => (m[1] === undefined ? `${name}-${m[2]!}` : m[2]!));
  return [name, ...subs];
}

/** The packages debian/control builds. */
const debianPackages = (control: string): string[] => [...control.matchAll(/^Package:\s*(\S+)\s*$/gm)].map((m) => m[1]!);

/** Every package name a script asks rpm or dpkg for the file list of. */
const queried = (script: string): string[] => [...script.matchAll(/\b(?:rpm\s+-ql|dpkg\s+-L)\s+([^\s)|;&]+)/g)].map((m) => m[1]!);

describe('the install check asks for the file list of a package this tree builds', () => {
  const built = new Set([...specPackages(read('packaging/plugin-qualification.spec')), ...debianPackages(read('debian/control'))]);

  it('reads the packages the spec and debian/control build', () => {
    expect(built).toContain('plugin-qualification');
    expect(built).toContain('plugin-qualification-contract');
    expect(built).toContain('plugin-qualification-l10n-ca');
    expect(built).toContain('plugin-qualification-langpack-ca');
  });

  it('packaging/check-installed.sh: every rpm -ql and dpkg -L', () => {
    const names = queried(read('packaging/check-installed.sh'));
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => !built.has(n))).toEqual([]);
  });

  it('is red on a name no package carries, a Provides among them', () => {
    expect(queried('x=$( (dpkg -L plugin-qualify 2>/dev/null || rpm -ql plugin-qualify) | grep y)').filter((n) => !built.has(n))).toEqual(['plugin-qualify', 'plugin-qualify']);
  });
});
