// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The default plugin search paths are ONE declaration, plugin-hostd-protocol's domain `search-paths` (CSD-02), and this
 * package keeps none of its own:
 *
 *  (a) JOB PROOF: a plugin installed only in a multiarch LV2 folder (/usr/lib/aarch64-linux-gnu/lv2, a folder the host
 *      searches and the old local list of this package did not name) is found by this package's default scan
 *      (`lv2BundlesOnPath` with no LV2_PATH). The system root is a scratch directory: the declaration is read from a copy of
 *      the domain whose folders are re-rooted under it, so the proof reads the declared list, not a list of the test's.
 *      Red before: the local list `.lv2 /usr/lib/lv2 /usr/lib64/lv2 ...` named no multiarch folder, so the bundle was not found.
 *  (b) the same for CLAP: /usr/local/lib/clap, a declared folder the old CLAP path lacked.
 *  (c) RATCHET: no source file of this package holds two folders of a declared list; the sabotage arm plants one in a copy of
 *      src and watches the ratchet go red, then removes it.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clapSearchPath } from "./clap-loader.js";
import { lv2BundlesOnPath } from "./lv2-loader.js";
import { declaredSearchPath, initSearchPathsDomain, initSearchPathsFromEnv, SearchPathsDomainError } from "./search-paths-domain.js";

const made: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "search-paths-"));
  made.push(d);
  return d;
};
afterEach(() => {
  initSearchPathsDomain(undefined);
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A contract directory whose search-paths domain is the real one with every absolute folder moved under `root`. */
function reRooted(root: string): string {
  const dir = join(root, "contract.d");
  mkdirSync(join(dir, "search-paths"), { recursive: true });
  const text = readFileSync(placeOfDomain(), "utf8").replace(/"(\/usr\/[^"]*)"/g, (_m, f: string) => JSON.stringify(join(root, f)));
  writeFileSync(join(dir, "search-paths", "search-paths.json"), text);
  return dir;
}

/** Where the domain the tests read lives: the setup's contract directory (OMX_CONTRACT_PATH). */
function placeOfDomain(): string {
  return join(process.env.OMX_CONTRACT_PATH ?? "", "search-paths", "search-paths.json");
}

describe("a plugin in a multiarch folder is found by the default scan", () => {
  it("LV2: the declared multiarch folder, no LV2_PATH", () => {
    const root = scratch();
    initSearchPathsDomain(reRooted(root));
    const bundle = join(root, "usr/lib/aarch64-linux-gnu/lv2", "multiarch-only.lv2");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, "manifest.ttl"), "# a bundle\n");
    expect(declaredSearchPath("lv2").some((f) => f.includes("aarch64-linux-gnu"))).toBe(true);
    expect(lv2BundlesOnPath({}, join(root, "home"))).toEqual([bundle]);
  });

  it("LV2: lilv's user folder ~/.lv2 is under the home it is read for", () => {
    const root = scratch();
    initSearchPathsDomain(reRooted(root));
    const bundle = join(root, "home", ".lv2", "user.lv2");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, "manifest.ttl"), "# a bundle\n");
    expect(lv2BundlesOnPath({}, join(root, "home"))).toEqual([bundle]);
  });

  it("CLAP: /usr/local/lib/clap is on the default search path", () => {
    const root = scratch();
    initSearchPathsDomain(reRooted(root));
    expect(clapSearchPath({}, join(root, "home"))).toContain(join(root, "usr/local/lib/clap"));
  });

  it("initSearchPathsFromEnv reads the first OMX_CONTRACT_PATH directory that holds the domain, and none leaves the place", () => {
    const root = scratch();
    const held = reRooted(root);
    initSearchPathsFromEnv({ OMX_CONTRACT_PATH: `${join(root, "none")}:${held}` });
    expect(declaredSearchPath("lv2").every((f) => f.startsWith("~") || f.startsWith(root))).toBe(true);
    initSearchPathsDomain(join(root, "nowhere"));
    initSearchPathsFromEnv({ OMX_CONTRACT_PATH: join(root, "none") });
    expect(() => declaredSearchPath("lv2")).toThrow(SearchPathsDomainError);
  });

  it("an absent domain is refused by name, never answered with a list of this package's own", () => {
    initSearchPathsDomain(join(scratch(), "nowhere"));
    expect(() => lv2BundlesOnPath({}, "/home/u")).toThrow(SearchPathsDomainError);
    expect(() => clapSearchPath({}, "/home/u")).toThrow(/search-paths/);
  });
});

/** The files under `dir` (source, not generated, not the tests that name folders to hold them) holding two or more folders of a declared list. */
export function secondLists(dir: string, lists: readonly (readonly string[])[], skip: (f: string) => boolean): string[] {
  const bad: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|mts|mjs|js|py|c|h)$/.test(e.name) && !skip(p)) {
        const text = readFileSync(p, "utf8");
        if (lists.some((l) => l.filter((f) => !f.startsWith("~") && text.includes(f)).length >= 2)) bad.push(p);
      }
    }
  };
  walk(dir);
  return bad;
}

describe("RATCHET: no second list of the default search paths", () => {
  const SRC = join(__dirname);
  const lists = (): string[][] => [[...declaredSearchPath("lv2")], [...declaredSearchPath("clap")]];
  // production source only: a test names folders as its fixtures
  const own = (f: string): boolean => /\.test\.m?ts$/.test(f);

  it("src holds none", () => {
    expect(secondLists(SRC, lists(), own)).toEqual([]);
  });

  it("sabotage: a planted list is found, and gone once removed", () => {
    const copy = scratch();
    cpSync(SRC, copy, { recursive: true });
    expect(secondLists(copy, lists(), own)).toEqual([]);
    const planted = join(copy, "planted.ts");
    writeFileSync(planted, `export const DIRS = ["${lists()[0]![1]}", "${lists()[0]![2]}"];\n`);
    expect(secondLists(copy, lists(), own)).toEqual([planted]);
    rmSync(planted);
    expect(secondLists(copy, lists(), own)).toEqual([]);
    expect(existsSync(planted)).toBe(false);
  });
});

/**
 * The protocol's own ratchet (pkg-config's searchpathsratchet of plugin-hostd-protocol, or SEARCH_PATHS_RATCHET) over
 * the whole tree, not src alone: bin, tools, man pages and scripts too (W6). Skipped by name, each
 * for its reason: prose and changelogs (docs/, *.md, debian/changelog); the tests and what they read as fixtures
 * (*.test.*, *.support.ts, test-setup.ts, fixtures/, tools/install-roundtrip.sh, tools/test_lv2_presets.py). The three
 * package-time watch lists (the spec's file triggers, the dpkg triggers, plugin-qualify-sync.path) are written at build by
 * packaging/watch-lists.mjs and are held here like every other file.
 */
describe("RATCHET: the protocol's search-paths ratchet over the whole tree", () => {
  const ROOT = join(__dirname, "..");
  const RATCHET = process.env["SEARCH_PATHS_RATCHET"]
    || spawnSync("pkg-config", ["--variable=searchpathsratchet", "plugin-hostd-protocol"], { encoding: "utf8" }).stdout?.trim() || "";
  // native/deps holds the headers `make -C native deps` fetches: another package's files, never this tree's
  const SKIP = ["/native/deps/", "/docs/", ".md", "/debian/changelog", ".test.", ".support.ts", "/test-setup.ts", "/fixtures/",
    "/tools/install-roundtrip.sh", "/tools/test_lv2_presets.py"];
  const run = (tree: string) => spawnSync("python3", [RATCHET, ...SKIP.flatMap((s) => ["--skip", s]), tree], { encoding: "utf8" });

  it("is installed, and its self-test refuses a planted list", () => {
    expect(RATCHET !== "" && existsSync(RATCHET), `no search-paths ratchet ("${RATCHET}"): install a plugin-hostd-protocol-devel that ships it or set SEARCH_PATHS_RATCHET`).toBe(true);
    const r = spawnSync("python3", [RATCHET, "--self-test"], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it("no file of the tree writes a default search list again", () => {
    const r = run(ROOT);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it("sabotage: the usage line put back to its old two folders is red", () => {
    const copy = scratch();
    const cli = readFileSync(join(__dirname, "qualify-cli.ts"), "utf8");
    writeFileSync(join(copy, "qualify-cli.ts"), cli);
    expect(run(copy).status).toBe(0);
    writeFileSync(join(copy, "qualify-cli.ts"), cli.replace("then the declared default list (domain search-paths)", "then ~/.clap, then /usr/lib/clap"));
    const r = run(copy);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toMatch(/qualify-cli\.ts writes a clap search path again/);
  });
});
