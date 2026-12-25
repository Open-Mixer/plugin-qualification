// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The native tools ask plugin-hostd-protocol's `phd_utf8_valid` (<plugin-hostd-protocol/surface.h>) what is UTF-8. No
 * file under `native/` carries a check of its own: the test of a tail byte, or a lead byte's range.
 *
 * A text scan, so each shape of check planted in the scan's input must be red first.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const NATIVE = join(dirname(fileURLToPath(import.meta.url)), "..", "native");
/** What only a check of UTF-8 holds. */
const MARKS = [/&\s*0xC0\)\s*[!=]=\s*0x80/i, />=\s*0xC2\s*&&/i];

const checks = (src: Record<string, string>): string[] =>
  Object.entries(src).flatMap(([file, text]) => text.split("\n").flatMap((line, i) => (MARKS.some((rx) => rx.test(line)) ? [`${file}:${String(i + 1)}`] : [])));

/** Every C file and header of native/, the fetched dependencies and the build left out. */
const sources = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(NATIVE, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.[ch]$/.test(f) && !/^(deps|build)\//.test(f))
      .map((f) => [f, readFileSync(join(NATIVE, f), "utf8")]),
  );

describe("what is UTF-8 is plugin-hostd-protocol's to say", () => {
  it("positive control: a planted check is red", () => {
    expect(checks({ "tail.c": "x\n  if ((s[1] & 0xC0) == 0x80) return 2;\n", "lead.h": "if (c >= 0xc2 && c <= 0xdf)" })).toEqual(["tail.c:2", "lead.h:1"]);
  });

  it("native/**/*.{c,h} carries no check of its own", () => {
    const src = sources();
    expect(Object.keys(src).length).toBeGreaterThan(10);
    expect(checks(src)).toEqual([]);
  });
});
