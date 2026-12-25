// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The temp-dir fence's POST, held by running setup inside a test: TMPDIR moves to a fresh empty directory, the teardown
 * sweeps it with whatever was left in it, restores TMPDIR, and only OMX_TMP_FENCE_STRICT=1 turns a leak into a failing exit.
 */
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import setup from "./tmp-fence.global-setup.js";

/** The fence setup installed: TMPDIR as it reads now, which must be set. */
function fenceDir(): string {
  const dir = process.env.TMPDIR;
  if (dir === undefined) throw new Error("setup left TMPDIR unset");
  return dir;
}

describe("tmp-fence setup", () => {
  const saved = { tmp: process.env.TMPDIR, strict: process.env.OMX_TMP_FENCE_STRICT, code: process.exitCode };
  afterEach(() => {
    process.env.TMPDIR = saved.tmp;
    if (saved.strict === undefined) delete process.env.OMX_TMP_FENCE_STRICT;
    else process.env.OMX_TMP_FENCE_STRICT = saved.strict;
    process.exitCode = saved.code;
  });

  it("moves TMPDIR to a fresh empty fence and restores it on teardown", () => {
    const before = process.env.TMPDIR;
    const teardown = setup();
    const fence = fenceDir();
    expect(fence).not.toBe(before);
    expect(fence).toMatch(new RegExp(`omx-tmpfence-${process.pid}-`));
    expect(readdirSync(fence)).toEqual([]);
    teardown();
    expect(existsSync(fence)).toBe(false);
    expect(process.env.TMPDIR).toBe(before);
  });

  it("restores an unset TMPDIR as unset", () => {
    delete process.env.TMPDIR;
    const base = tmpdir();
    const teardown = setup();
    const fence = fenceDir();
    expect(dirname(fence)).toBe(base);
    teardown();
    expect(existsSync(fence)).toBe(false);
    expect(process.env.TMPDIR).toBeUndefined();
  });

  it("sweeps what the tests left; only strict mode fails the run", () => {
    delete process.env.OMX_TMP_FENCE_STRICT;
    process.exitCode = undefined;
    let teardown = setup();
    let fence = fenceDir();
    writeFileSync(join(fence, "leak"), "x");
    teardown();
    expect(existsSync(fence)).toBe(false);
    expect(process.exitCode).toBeUndefined();

    process.env.OMX_TMP_FENCE_STRICT = "1";
    teardown = setup();
    fence = fenceDir();
    writeFileSync(join(fence, "leak"), "x");
    teardown();
    expect(existsSync(fence)).toBe(false);
    expect(process.exitCode).toBe(1);
  });
});
