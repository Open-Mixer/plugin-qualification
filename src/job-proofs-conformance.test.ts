// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * docs/job-proofs.md is this repository's job ledger, in the openmixer ledger's own columns (job | tier | proof | shadow
 * probe | strongest evidence today), so openmixer's job-proofs tool reads it unchanged. This holds it, as openmixer's
 * job-proofs-conformance.test.ts holds its own:
 *  - a tier-1 row cites `<repo-relative file>:<test name>`: the file exists and holds that name verbatim, and the row's
 *    evidence names the run that shows it as `Run: <workflow file>:<line> <text>`, a line that holds that text;
 *  - the owed set is shrink-only: an owed job missing from OWED is a new debt; a job that gains a proof leaves OWED;
 *  - a job in PROVEN cannot vanish or fall back to owed: deleting a proof is a failure, not a clean-up.
 * The arms plant each failure in a copy of the ledger and require it seen, so the check is not decoration.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HEADER = ["job", "tier", "proof", "shadow probe", "strongest evidence today"];

/** The base. Edit these only by moving a job from OWED to PROVEN: the owed set only shrinks. */
const OWED = new Set([
  "qualify, pin, and plugin-hostd loads exactly the pinned binary",
  "a pin written by the sync holds the files plugin-hostd names",
]);
const PROVEN = new Set<string>();

interface Row { readonly line: number; readonly cells: string[] }

function rows(text: string): { rows: Row[]; header: boolean } {
  const out: Row[] = [];
  let header = false;
  text.split("\n").forEach((raw, i) => {
    if (!raw.startsWith("|")) return;
    const cells = raw.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (cells.map((c) => c.toLowerCase()).join("|") === HEADER.join("|")) header = true;
    else if (header && cells.length === 5 && !/^[-: ]+$/.test(cells[0] ?? "")) out.push({ line: i + 1, cells });
  });
  return { rows: out, header };
}

/** What is wrong with a ledger text, in a reader's order; empty means it holds. */
export function faults(text: string, root: string, owed = OWED, proven = PROVEN): string[] {
  const { rows: rs, header } = rows(text);
  if (!header) return [`no table headed ${HEADER.join(" | ")}`];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { line, cells } of rs) {
    const [job = "", tier = "", proof = "", , evidence = ""] = cells;
    if (/^\D*1/.test(tier)) {
      seen.add(job);
      const at = proof.indexOf(":");
      const file = at < 0 ? "" : proof.slice(0, at);
      const name = at < 0 ? "" : proof.slice(at + 1);
      if (file === "" || name === "" || !existsSync(join(root, file))) out.push(`line ${line}: ${job}: tier 1 cites "${file}", not a file in the tree`);
      else if (!readFileSync(join(root, file), "utf8").includes(name)) out.push(`line ${line}: ${job}: ${file} holds no test named "${name}"`);
      const run = /Run: (\S+):(\d+) ([^.]+?)\./.exec(evidence);
      if (run === null) out.push(`line ${line}: ${job}: tier 1 names no "Run: <workflow>:<line> <text>"`);
      else {
        const wf = existsSync(join(root, run[1]!)) ? readFileSync(join(root, run[1]!), "utf8").split("\n") : [];
        if (!(wf[Number(run[2]) - 1] ?? "").includes(run[3]!)) out.push(`line ${line}: ${job}: ${run[1]}:${run[2]} does not hold "${run[3]}"`);
      }
    } else if (!owed.has(job)) out.push(`line ${line}: ${job}: a new owed job; the owed set only shrinks`);
  }
  for (const j of proven) if (!seen.has(j)) out.push(`the proven job "${j}" is gone or no longer tier 1`);
  return out;
}

const text = readFileSync(join(ROOT, "docs/job-proofs.md"), "utf8");
const HEAD = `${HEADER.join(" | ")}`;
const table = (...r: string[]): string => `| ${HEAD} |\n|---|---|---|---|---|\n${r.join("\n")}\n`;
const GOOD = "| a proven job | **1 — job proof EXISTS** | src/job-proofs-conformance.test.ts:the owed set only shrinks | measured only | Run: .github/workflows/ci.yml:1 name: ci. |";
const SELF = new Set<string>(["a proven job"]);

describe("docs/job-proofs.md", () => {
  it("holds: every tier-1 row's test and run exist, no owed job beyond the base, no proven row gone", () => {
    expect(faults(text, ROOT)).toEqual([]);
  });

  it("lists every job of the base, owed or proven", () => {
    const jobs = rows(text).rows.map((r) => r.cells[0]);
    for (const j of [...OWED, ...PROVEN]) expect(jobs).toContain(j);
  });

  it("sabotage: an owed job beyond the base is refused", () => {
    expect(faults(text + "| a job nobody listed | 2 — stand-in | — | measured only | none |\n", ROOT)).toEqual([expect.stringContaining("a new owed job")]);
  });

  it("sabotage: a proven row removed is refused", () => {
    expect(faults(table(), ROOT, new Set(), SELF)).toEqual([expect.stringContaining("is gone or no longer tier 1")]);
  });

  it("sabotage: a proven row fallen back to owed is refused", () => {
    expect(faults(table("| a proven job | 2 — stand-in | — | measured only | none |"), ROOT, new Set(SELF), SELF)).toEqual([expect.stringContaining("is gone or no longer tier 1")]);
  });

  it("a well-formed tier-1 row passes (the control the arms below break)", () => {
    expect(faults(table(GOOD), ROOT, new Set(), SELF)).toEqual([]);
  });

  it("sabotage: a proof citing a file that is not there is refused", () => {
    expect(faults(table(GOOD.replace("src/job-proofs", "src/gone-job-proofs")), ROOT, new Set(), SELF)).toEqual([expect.stringContaining("not a file in the tree")]);
  });

  it("sabotage: a proof citing a test the file does not hold is refused", () => {
    expect(faults(table(GOOD.replace("the owed set only shrinks", ["no", "such", "name"].join(" "))), ROOT, new Set(), SELF)).toEqual([expect.stringContaining("holds no test named")]);
  });

  it("sabotage: a run line that does not hold its text is refused", () => {
    expect(faults(table(GOOD.replace("ci.yml:1 name: ci", "ci.yml:1 name: nothing like it")), ROOT, new Set(), SELF)).toEqual([expect.stringContaining("does not hold")]);
  });
});
