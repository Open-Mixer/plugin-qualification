// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/** The scan of a `.clap` in its own child: what of its end is an answer about the file, and what is a refusal. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { clapMachine } from "./clap-machine.support.js";
import { clapDigests, runClapScan, runClapScanOfBytes, scannedFile } from "./clap-scan-run.js";

const scratch = mkdtempSync(join(tmpdir(), "clap-scan-run-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the scan of one .clap", () => {
  it("answers for the file it was given and for no other", () => {
    const m = clapMachine(scratch, ["org.example.one"], "7");
    const file = join(m.clap, "multi.clap");
    const run = runClapScan(file, m.env, 1);
    expect(scannedFile(run, file)).toMatchObject({ plugins: [{ id: "org.example.one", version: "7" }] });
    expect(() => scannedFile(run, join(m.clap, "other.clap"))).toThrow(/no entry/);
  });

  it("is refused without a budget, and a run that was killed throws its own error", () => {
    const m = clapMachine(scratch, ["org.example.one"]);
    const file = join(m.clap, "multi.clap");
    expect(() => runClapScan(file, m.env, 0)).toThrow(/budget/);
    expect(() => scannedFile({ ...runClapScan(file, m.env, 1), error: new Error("ETIMEDOUT") }, file)).toThrow("ETIMEDOUT");
  });

  it("says the bytes it is of, unless they changed since the digests given or cannot be digested", () => {
    const m = clapMachine(scratch, ["org.example.one"]);
    const file = join(m.clap, "multi.clap");
    const before = clapDigests(file, m.env);
    expect(runClapScanOfBytes(file, m.env, 1)).toMatchObject({ digests: before, run: { status: 0 } });
    writeFileSync(file, "other bytes");
    expect(runClapScanOfBytes(file, m.env, 1, before)).toMatchObject({ unknown: "the file changed while it was scanned", run: { status: 0 } });
    rmSync(file);
    const gone = runClapScanOfBytes(file, m.env, 1);
    expect(gone.run.status).toBe(0);
    expect(gone).not.toHaveProperty("digests");
  });
});
