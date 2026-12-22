// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Every Debian binary package's one-line synopsis (debian/control `Description:`) starts with no article. (The spec's
 * language packs' `Summary:` lines are langpacks.py's, and rpm runs no lintian.)
 * The Debian build runs `lintian --fail-on error,warning` (Open-Mixer/.github build-deb.sh, on GitHub and on our hosts alike),
 * and description-synopsis-starts-with-article is a warning: v0.26.1's first local build made every deb and then failed on
 * plugin-qualification-contract's "the words of ...", so nothing was published. The suite holds the rule where every run
 * reads it, not only the release build.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const ARTICLE = /^(a|an|the)\s/i;

/** The synopses of a file, each with the line that holds it. */
function synopses(text: string, field: string): { line: string; synopsis: string }[] {
  return [...text.matchAll(new RegExp(`^${field}:[ \\t]*(.*)$`, 'gm'))].map((m) => ({ line: m[0], synopsis: m[1]!.trim() }));
}

describe('a package synopsis starts with no article (lintian description-synopsis-starts-with-article)', () => {
  for (const [file, field] of [['debian/control', 'Description']] as const) {
    it(`${file}: every ${field}`, () => {
      const found = synopses(read(file), field);
      expect(found.length).toBeGreaterThan(1);
      expect(found.filter((s) => ARTICLE.test(s.synopsis)).map((s) => s.line)).toEqual([]);
    });
  }
  it('is red on a synopsis that starts with one', () => {
    expect(synopses('Description: the words\nDescription: words', 'Description').filter((s) => ARTICLE.test(s.synopsis))).toHaveLength(1);
  });
});
