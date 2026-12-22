// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A public repository's devel tag never reads production. Our hosts pack the tag's build-dependency closure into the
 * draft release devel/<tag>-deps (Open-Mixer/.github actions/devel-deps), and build-rpm.yml and build-deb.yml build
 * against that set alone and skip their own install checks for it. release.yml's install-and-qualify job (`installed`)
 * added the OpenMixer channel, which on a tag is production: it serves none of the wave, so a devel tag's run went red
 * after its packages had built (plugin-qualification#310). The set holds build dependencies only, never the run-time
 * packages released after this one (plugin-hostd, plugin-qualification-db), so on such a tag the job does not run.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
const FIND_IF =
  "if: startsWith(github.ref, 'refs/tags/v') && github.event_name == 'push' && github.event.repository.private == false";
const SKIP = "needs.matrix.outputs.deps-release == ''";

/** The body of one top-level job of a workflow, '' when absent. */
function job(text: string, name: string): string {
  const at = text.indexOf(`\n  ${name}:\n`);
  if (at < 0) return '';
  const rest = text.slice(at + 1);
  const next = /\n {2}[a-z][\w-]*:\n/.exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
}

/** What is wrong with a release.yml's devel-tag wiring; empty when every channel install skips a tag with its set. */
function develDepsProblems(text: string): string[] {
  const problems: string[] = [];
  const matrix = job(text, 'matrix');
  const find = matrix.split(/\n(?= {6}- )/).find((s) => /devel-deps@/.test(s) && /mode: find\b/.test(s)) ?? '';
  if (!find) problems.push('matrix: no devel-deps find step');
  else {
    if (!find.includes(FIND_IF)) problems.push('matrix: the find step does not run on a public v* tag alone');
    if (!/^ {6}- id: deps$/m.test(find)) problems.push('matrix: the find step is not id deps');
  }
  if (!matrix.includes('deps-release: ${{ steps.deps.outputs.deps-release }}')) problems.push('matrix: no deps-release output');
  if (!/^ {6}contents: write$/m.test(matrix)) problems.push('matrix: its token cannot read a draft release (contents: write)');
  for (const name of [...text.matchAll(/\n {2}([a-z][\w-]*):\n/g)].map((m) => m[1] ?? '')) {
    const body = job(text, name);
    if (!/add-openmixer@/.test(body)) continue;
    const cond = /^ {4}if: (.*)$/m.exec(body)?.[1] ?? '';
    if (!cond.includes(SKIP)) problems.push(`${name}: adds the channel on a devel tag that has its set`);
  }
  return problems;
}

describe('a devel tag of release.yml reads its dependency set, never production', () => {
  it('release.yml adds the channel somewhere, so the check reads something', () => {
    expect(RELEASE).toMatch(/add-openmixer@/);
  });
  it('the matrix job finds the set and every job adding the channel skips a tag that has one', () => {
    expect(develDepsProblems(RELEASE)).toEqual([]);
  });
  it('is red without the find step, without the skip, or with a read-only token', () => {
    const noFind = RELEASE.split(/\n(?= {6}- )/).filter((s) => !/devel-deps@/.test(s)).join('\n');
    expect(develDepsProblems(noFind)).toContain('matrix: no devel-deps find step');
    expect(develDepsProblems(RELEASE.replace(` && ${SKIP}`, ''))).toContain(
      'installed: adds the channel on a devel tag that has its set',
    );
    expect(
      develDepsProblems(RELEASE.replace(/(\n {2}matrix:\n[\s\S]*?\n {6})contents: write\n/, '$1contents: read\n')),
    ).toContain('matrix: its token cannot read a draft release (contents: write)');
  });
});
