// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The temp-dir fence: the run's TMPDIR is a fresh directory of its own, removed when the run ends. `test-setup.ts` made one
 * `qualify-contract-dir-*` per test file and removed it in a `process.on("exit")` that a vitest worker does not reach when it is
 * terminated: 1058 of them filled r1's /tmp (2026-12-11). Everything a test or a program it spawns makes under os.tmpdir() lands in
 * the fence and goes with it, whatever the worker did. OMX_TMP_FENCE_STRICT=1 fails a run that leaves entries (a lane finding its leaks).
 * (Each repository carries its own copy of this fence, there being no shared package for it.)
 */
import assert from "node:assert";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Fence the run's temp dir: point TMPDIR at a fresh directory and hand vitest the teardown that sweeps it.
 * PRE: os.tmpdir() names an existing directory (asserted; a missing one would fail the run before any test).
 * POST: TMPDIR names a fresh, empty `omx-tmpfence-<pid>-*` directory under the old temp dir; the returned teardown removes
 * it with everything in it, restores TMPDIR as it was (unset stays unset), reports what the tests left and, under
 * OMX_TMP_FENCE_STRICT=1, sets a failing exit code when they left anything.
 */
export default function setup(): () => void {
  const base = tmpdir();
  assert(statSync(base, { throwIfNoEntry: false })?.isDirectory(), `tmp-fence: the temp dir ${base} is not a directory`);
  const before = process.env.TMPDIR;
  const fence = mkdtempSync(join(base, `omx-tmpfence-${process.pid}-`));
  assert(readdirSync(fence).length === 0, `tmp-fence: the fresh ${fence} is not empty`);
  process.env.TMPDIR = fence;
  return () => {
    let left: string[] = [];
    try {
      left = readdirSync(fence);
    } catch {
      /* gone */
    }
    rmSync(fence, { recursive: true, force: true, maxRetries: 3 });
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    if (left.length === 0) return;
    process.stderr.write(`tmp-fence: ${left.length} entries left in TMPDIR by the tests (swept): ${left.slice(0, 8).join(", ")}\n`);
    if (process.env.OMX_TMP_FENCE_STRICT === "1") process.exitCode = 1;
  };
}
