// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/** `compareMain`'s answers that need no host: each is given in a process of its own, as the command gives it. */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const RUN = new URL("../tools/compare-run.mjs", import.meta.url).href;
const compareMain = (argv: unknown): { status: number | null; stdout: string; stderr: string } =>
  spawnSync(process.execPath, ["--input-type=module", "-e", `const { compareMain } = await import(${JSON.stringify(RUN)}); process.exit(await compareMain(${JSON.stringify(argv)}));`], { encoding: "utf8" });

describe("compareMain", () => {
  it("prints its help and answers 0", () => {
    const r = compareMain(["--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("--timeout-ms");
  });
  it("answers 2 to a word it does not know, and says how it is used", () => {
    const r = compareMain(["--no-such-option"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("plugin-qualify compare: ");
  });
  it("PRE: refuses what is no list of words", () => {
    for (const argv of ["--help", [1]]) expect(compareMain(argv).stderr).toContain("compareMain: argv is a list of words");
  });
});
