// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * ONE OWNER OF A PLUGIN'S IDENTITY: ITS KEY `urn:clap:<id>`, ITS ADDRESS `clap:<path>#<id>`, AND THE PIN KEY.
 *
 * The key and the address are plugin-hostd-protocol's grammar (its domain identity), formatted and read by that
 * package's codec (clapKey, clapKeyId, clapAddress, clapAddressParts; C phd_clap_*), which hosting-suitability.ts
 * re-exports. The contract audit of 2026-12-10 found this package composing the address by hand in five places, none
 * percent-encoding the path (CSD-04), and the console keeping a second reader of the key (CSD-03). The protocol's
 * identity ratchet, run here over the whole tree (sources, tools, native code and tests), holds the count at zero:
 * a quoted prefix, a prefix with a partial id, or a template that puts a value after a prefix is red. The ratchet is
 * the installed one (pkg-config --variable=identityratchet plugin-hostd-protocol, or IDENTITY_RATCHET); a tree with
 * none fails by name, never skips.
 *
 * The pin key keeps its own owner here (#291): `pinKeyOf` in pins-file.ts, with `pluginUri` in hosting-suitability.ts;
 * a new ternary choosing the key by format elsewhere is red.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SRC);
const KEY_OWNERS = new Set(["hosting-suitability.ts", "pins-file.ts"]);

/** a key chosen by format in place: the ternary whose clap arm builds a CLAP key */
export const KEY_TERNARY = /format\s*===\s*["']clap["']\s*\?\s*(?:clapKey|clapPinUri|pinKeyOf|["'`]urn:clap:)/;

/** the installed identity ratchet: IDENTITY_RATCHET, else pkg-config's identityratchet of plugin-hostd-protocol */
function ratchet(): string {
  const env = process.env.IDENTITY_RATCHET;
  if (env) return env;
  const r = spawnSync("pkg-config", ["--variable=identityratchet", "plugin-hostd-protocol"], { encoding: "utf8" });
  return (r.stdout ?? "").trim();
}

/** the code lines of a source, its comment lines left out */
function codeLines(text: string): Array<{ line: number; code: string }> {
  return text
    .split("\n")
    .map((code, i) => ({ line: i + 1, code }))
    .filter(({ code }) => !/^\s*(\/\/|\/\*|\*)/.test(code));
}

/** where `pattern` appears in code of the package's sources, an owner in `owners` left out */
export function copiesOf(pattern: RegExp, owners: ReadonlySet<string>, read: (f: string) => string = (f) => readFileSync(join(SRC, f), "utf8")): string[] {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".d.ts") && !f.includes("fixtures") && !owners.has(f));
  return files.flatMap((f) => codeLines(read(f)).filter(({ code }) => pattern.test(code)).map(({ line, code }) => `${f}:${line}: ${code.trim()}`));
}

/** a hand-built address, spelled from parts so that this file is not itself refused */
const PLANT = "\nexport const back = (path: string, id: string) => `cl" + "ap:${path}#${id}`;\n";

describe("one owner of a plugin's key and address: plugin-hostd-protocol's codec", () => {
  const tool = ratchet();

  it("the installed identity ratchet is there (no ratchet is red, never a skip)", () => {
    expect(tool !== "" && existsSync(tool), `no identity ratchet (pkg-config --variable=identityratchet plugin-hostd-protocol gave "${tool}"): install plugin-hostd-protocol-devel >= 0.23.0 or set IDENTITY_RATCHET`).toBe(true);
  });

  it("the ratchet refuses each planted rule (its own sabotage arms)", () => {
    const r = spawnSync("python3", [tool, "--self-test"], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it("a key built by hand in a copy of this package's source is refused (sabotage on a real file)", () => {
    const work = mkdtempSync(join(tmpdir(), "identity-ratchet-"));
    try {
      writeFileSync(join(work, "pins-file.ts"), readFileSync(join(SRC, "pins-file.ts"), "utf8") + PLANT);
      const r = spawnSync("python3", [tool, work], { encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/pins-file\.ts:\d+: template: /);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("no line of this repository builds or reads a key or an address by hand", () => {
    const r = spawnSync("python3", [tool, ROOT], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});

describe("one owner of the pin key", () => {
  it("a planted ternary is found (sabotage control)", () => {
    const planted = (f: string) => (f === "pin-match.ts" ? 'const j = p.format === "clap" ? clapKey(p.id) : p.id;\n' : "");
    expect(copiesOf(KEY_TERNARY, KEY_OWNERS, planted)).toEqual(['pin-match.ts:1: const j = p.format === "clap" ? clapKey(p.id) : p.id;']);
  });

  it("the owner carries what the ratchet looks for (positive control)", () => {
    const owner = readFileSync(join(SRC, "hosting-suitability.ts"), "utf8");
    expect(codeLines(owner).some(({ code }) => /format === "clap" \? clapKey/.test(code))).toBe(true);
  });

  it("no source but the owners chooses a plugin's key by its format", () => {
    expect(copiesOf(KEY_TERNARY, KEY_OWNERS)).toEqual([]);
  });
});
