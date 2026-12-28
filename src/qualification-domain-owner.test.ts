// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The `qualification` domain is this package's again (contract.d/qualification/, the qualification recut's wave 2: the judge
 * owns its words): plugin-hostd's from the vocabulary sorting pass (row V5) until then, it moved here with the engine with
 * its catalogs, and plugin-qualification-contract ships it (tests/contract/ holds it). The words are frozen in
 * fixtures/qualification-golden.json (item -> [title, word] pairs), taken from this package's own domain 1.4.0 at 2d6aefc,
 * grown with plugin-hostd's additions (QUALIFICATION_UNIT_PROVENANCES, the reason
 * params unmeasuredReason, fromRate and signal, the param word remove, QUALIFICATION_GROUPABLE_CONDITIONAL_CODES,
 * QUALIFICATION_NO_FIGURES_REASONS: its domain 0.1.4) and with the engine's items of the domain 0.2.0
 * (QUALIFICATION_ENGINE_REFUSALS, QUALIFICATION_DEPTHS, QUALIFICATION_SERVERS, and the behaviour run's QUALIFICATION_BEHAVIOUR_GROUPS,
 * QUALIFICATION_BEHAVIOUR_STEPS and adapter host plugin-hostd) and the domain 0.4.0's
 * QUALIFICATION_OWN_CHAIN_CONDITIONAL_CODES; QUALIFICATION_MACHINE_CLASSES, which nothing
 * reads, was dropped by plugin-hostd 0.21.0: the golden file lacks it and the domain must too.
 *
 *  a. golden: the domain the package reads holds the golden words;
 *  c. sabotage: a scratch contract directory with one word removed is refused by name by the vocabulary the package builds;
 *  d. the domain is in this tree, owned by plugin-qualification; the packaging names no old plugin-qualify -contract package;
 *     the one other relation naming plugin-qualify is the rename's upgrade path, in the shape omx-contract docs/naming.md rule 6 gives;
 *  e. plugin-qualification-contract ships it, and the domain `machine` beside it (tests/contract/test_machine_owned.py holds its
 *     words): a noarch (Architecture: all) package built by `make install-contract`, which the program requires at its own
 *     version, and plugin-hostd-contract is required for the history domain alone;
 *  f. no two packages own one of these files: the package says from which version of plugin-hostd-contract on it can stand beside
 *     it, one row of packaging/deps.txt for both domains.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildVocabulary } from "./measurement/vocabulary.js";
import { openQualificationDomainAt } from "./qualification-domain-node.js";
import { INSTALLED_CONTRACT_DIR } from "./qualification-installed-dir.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(PKG, rel), "utf8");
const golden = JSON.parse(read("fixtures/qualification-golden.json")) as Record<string, [string, string][]>;

type Doc = { components: { schemas: Record<string, { oneOf?: { const: string; title: string }[] }> } };
/** The words items and their words; a scalar (QUALIFICATION_LATENCY_LINE_MS) has none, and latency-line-domain.test.ts holds it. */
const pairs = (doc: Doc): Record<string, [string, string][]> =>
  Object.fromEntries(Object.entries(doc.components.schemas).flatMap(([k, v]) => (v.oneOf === undefined ? [] : [[k, v.oneOf.map((e): [string, string] => [e.title, e.const])]])));

describe("the words the package reads are the golden ones", () => {
  it("the domain of the contract directory the tests read holds every golden item and word", () => {
    const doc = JSON.parse(readFileSync(join(INSTALLED_CONTRACT_DIR, "qualification", "qualification.json"), "utf8")) as Doc;
    const got = pairs(doc);
    expect(Object.keys(got).sort()).toEqual(Object.keys(golden).sort());
    for (const [item, words] of Object.entries(golden)) {
      expect(got[item], item).toEqual(words);
    }
  });
  it("the reader opens it and builds the vocabulary", () => {
    expect(buildVocabulary(openQualificationDomainAt(INSTALLED_CONTRACT_DIR)).VOICE_BASES).toEqual(["declared", "probe"]);
  });
  it("a scratch contract directory with one word removed is refused by name", () => {
    const dir = mkdtempSync(join(tmpdir(), "qualification-owner-"));
    try {
      cpSync(join(INSTALLED_CONTRACT_DIR, "qualification"), join(dir, "qualification"), { recursive: true });
      const file = join(dir, "qualification", "qualification.json");
      const doc = JSON.parse(readFileSync(file, "utf8")) as Doc;
      const item = doc.components.schemas.QUALIFICATION_MEASUREMENT_LATENCY_SCALING!;
      item.oneOf = item.oneOf!.filter((e) => e.title !== "fixedFrame");
      writeFileSync(file, JSON.stringify(doc));
      expect(pairs(doc).QUALIFICATION_MEASUREMENT_LATENCY_SCALING).not.toEqual(golden.QUALIFICATION_MEASUREMENT_LATENCY_SCALING);
      expect(() => buildVocabulary(openQualificationDomainAt(dir))).toThrow(/QUALIFICATION_MEASUREMENT_LATENCY_SCALING/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// the pruned package's name, built from its parts: this guard asserts it is absent, so the literal never stands in the tree
const OLD_PACKAGE = ["plugin-qualify", "contract"].join("-");

describe("the domain is this package's: its document is here, packaging names no old -contract package", () => {
  it.each(["qualification", "machine"])("this tree holds the domain %s, owned by plugin-qualification, and the tests read that copy", (domain) => {
    const file = join(domain, `${domain}.json`);
    const doc = JSON.parse(read(join("contract.d", file))) as { info: { "x-owner": string } };
    expect(doc.info["x-owner"]).toBe("plugin-qualification");
    expect(readFileSync(join(INSTALLED_CONTRACT_DIR, file), "utf8")).toBe(read(join("contract.d", file)));
  });
  it("the spec and debian/control build or name no old -contract package of plugin-qualify", () => {
    const spec = read("packaging/plugin-qualification.spec").split("%changelog")[0]!;
    const control = read("debian/control");
    const rules = read("debian/rules");
    expect(existsSync(join(PKG, "debian", `${OLD_PACKAGE}.install`))).toBe(false);
    // the old package is named once, where the release that dropped it declares it gone: Obsoletes in the spec, Breaks and
    // Replaces in debian/control, each below the package's own version (a host holding it upgrades; no typed floor), the
    // control's in the one Breaks and the one Replaces field it shares with the rename's upgrade path
    const below = "< %{version}-%{release}";
    const debBelow = "(<< ${binary:Version})";
    const declared = [`Obsoletes: ${OLD_PACKAGE} ${below}`, `Breaks: ${OLD_PACKAGE} ${debBelow}, plugin-qualify ${debBelow}`, `Replaces: ${OLD_PACKAGE} ${debBelow}, plugin-qualify ${debBelow}`];
    expect(spec.split("\n").filter((l) => l.includes(OLD_PACKAGE) && !l.startsWith("#"))).toEqual([declared[0]]);
    expect(control.split("\n").filter((l) => l.includes(OLD_PACKAGE) && !l.startsWith("#"))).toEqual([declared[1], declared[2]]);
    // the n23 rename's upgrade path (omx-contract docs/naming.md, rule 6, for one release): the package and its language
    // packs. The spec obsoletes and provides plugin-qualify from the main package and each plugin-qualify-langpack-<lang> from
    // its new pack (langpacks.py writes those from omx-contract's naming/modules.json); debian/control breaks and replaces
    // plugin-qualify in the one Breaks and the one Replaces field it shares with the -contract package's, and each
    // plugin-qualify-l10n-<lang> from its new pack's stanza (langpacks.py again)
    const undeclared = (text: string) => text.split("\n").filter((l) => !declared.includes(l) && !l.startsWith("#") && !l.startsWith(" ")).join("\n");
    for (const [name, text] of [["spec", undeclared(spec)], ["control", undeclared(control)], ["rules", rules], ["release.yml", read(".github/workflows/release.yml")]] as const) {
      expect(text, name).not.toContain(OLD_PACKAGE);
      expect(text, name).not.toMatch(/contract\.d\/qualification/);
    }
    expect(spec).not.toMatch(/^%package contract$/m);
    // every relation item naming qualify, one per item: a field's continuation lines joined, its comma list split
    const items = (text: string): { field: string; item: string }[] =>
      text
        .replace(/\n[ \t]+(?=\S)/g, " ")
        .split("\n")
        .flatMap((l) => {
          const m = /^(Breaks|Replaces|Conflicts|Provides|Obsoletes):\s*(.*)$/.exec(l);
          return m === null ? [] : m[2]!.split(",").map((i) => ({ field: m[1]!, item: i.trim() })).filter((r) => r.item.includes("qualify"));
        });
    // the rename's upgrade path is the one relation besides the -contract package's that may name plugin-qualify, each item in
    // exactly the rule's shape; any other shape (the -contract package provided again, a Conflicts, a typed version) is refused
    const shapes: Record<"spec" | "control", Record<string, RegExp>> = {
      spec: { Obsoletes: /^(plugin-qualify(?:-langpack-[a-z]{2})?) < %\{version\}-%\{release\}$/, Provides: /^(plugin-qualify(?:-langpack-[a-z]{2})?) = %\{version\}-%\{release\}$/ },
      control: { Replaces: /^(plugin-qualify(?:-l10n-[a-z]{2})?) \(<< \$\{binary:Version\}\)$/, Breaks: /^(plugin-qualify(?:-l10n-[a-z]{2})?) \(<< \$\{binary:Version\}\)$/ },
    };
    const contractItem = { spec: `${OLD_PACKAGE} ${below}`, control: `${OLD_PACKAGE} ${debBelow}` };
    const named = (kind: "spec" | "control", field: string) =>
      items(kind === "spec" ? spec : control)
        .filter((r) => r.field === field && r.item !== contractItem[kind])
        .map((r) => shapes[kind][field]?.exec(r.item)?.[1])
        .sort();
    for (const kind of ["spec", "control"] as const) {
      const stray = items(kind === "spec" ? spec : control).filter((r) => r.item !== contractItem[kind] && shapes[kind][r.field]?.test(r.item) !== true);
      expect(stray, kind).toEqual([]);
    }
    // the path is whole: the package and every language pack, obsoleted and provided in the spec, replaced and broken in
    // debian/control
    const langs = ["ca", "es", "fr", "de", "it", "pt"];
    const wholeSpec = ["plugin-qualify", ...langs.map((l) => `plugin-qualify-langpack-${l}`)].sort();
    const wholeControl = ["plugin-qualify", ...langs.map((l) => `plugin-qualify-l10n-${l}`)].sort();
    expect(named("spec", "Obsoletes")).toEqual(wholeSpec);
    expect(named("spec", "Provides")).toEqual(wholeSpec);
    expect(named("control", "Replaces")).toEqual(wholeControl);
    expect(named("control", "Breaks")).toEqual(wholeControl);
  });
});

const CONTRACT_PACKAGE = "plugin-qualification-contract";

/** the lines of one spec section, from its header to the next section header */
function specSection(spec: string, header: string): string[] {
  const lines = spec.split("\n");
  const at = lines.indexOf(header);
  if (at < 0) return [];
  const end = lines.findIndex((l, i) => i > at && /^%(package|description|files|prep|build|install|check|post|pre|changelog)\b/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : end);
}

/** the fields of one debian/control stanza, by the package it names */
function controlStanza(control: string, pkg: string): string {
  return control.split(/\n\n+/).find((s) => s.startsWith(`Package: ${pkg}\n`)) ?? "";
}

describe("plugin-qualification-contract ships both domains", () => {
  const spec = read("packaging/plugin-qualification.spec").split("%changelog")[0]!;
  const control = read("debian/control");
  const rules = read("debian/rules");
  it("the spec builds it noarch from make install-contract and the program requires it at its own version", () => {
    expect(specSection(spec, `%package -n ${CONTRACT_PACKAGE}`)).toContain("BuildArch: noarch");
    expect(spec).toMatch(new RegExp(`^Requires: ${CONTRACT_PACKAGE} = %\\{version\\}-%\\{release\\}$`, "m"));
    expect(specSection(spec, "%install").join("\n")).toMatch(/\binstall-contract DESTDIR=%\{buildroot\}/);
    const files = specSection(spec, `%files -n ${CONTRACT_PACKAGE}`).filter((l) => l && !l.startsWith("#"));
    expect(files).toEqual(["%{omx_contract_dir}/qualification/", "%{omx_contract_dir}/machine/", "%{omx_contract_dir}/plugin-qualification/"]);
  });
  it("debian/control builds it Architecture: all, debian/rules installs it, and the program depends on it at its version", () => {
    const stanza = controlStanza(control, CONTRACT_PACKAGE);
    expect(stanza).toMatch(/^Architecture: all$/m);
    expect(controlStanza(control, "plugin-qualification")).toMatch(new RegExp(`[ ]${CONTRACT_PACKAGE} \\(= \\$\\{source:Version\\}\\)(,|$)`, "m"));
    expect(rules).toMatch(new RegExp(`install-contract DESTDIR=\\$\\(CURDIR\\)/debian/${CONTRACT_PACKAGE}\\b`));
  });
  it("plugin-hostd-contract stays required for the history domain alone, which src/history-domain.ts reads", () => {
    expect(read("src/history-domain.ts")).toMatch(/plugin-hostd\/history/);
    expect(spec).toMatch(/^Requires: plugin-hostd-contract$/m);
    expect(controlStanza(control, "plugin-qualification")).toMatch(/[ ]plugin-hostd-contract(,|$)/m);
    const reason = spec.split("\n").findIndex((l) => l === "Requires: plugin-hostd-contract");
    expect(spec.split("\n")[reason - 1], "the line above names the history domain").toMatch(/plugin-hostd\/history/);
  });
  it("a plugin-hostd-contract that still ships the machine domain is refused beside it by rpm, and gives its files over in dpkg", () => {
    const moved = read("packaging/deps.txt").split("\n").filter((l) => l.startsWith("moved:")).map((l) => l.trim().split(/\s+/));
    expect(moved).toEqual([["moved:", "plugin-hostd-contract", "plugin-hostd-contract", "0.27.0"]]);
    const section = specSection(spec, `%package -n ${CONTRACT_PACKAGE}`);
    expect(section.filter((l) => l.startsWith("Conflicts:"))).toEqual(["Conflicts: plugin-hostd-contract < 0.27.0"]);
    const stanza = controlStanza(control, CONTRACT_PACKAGE).split("\n");
    expect(stanza.filter((l) => /^(Breaks|Replaces):/.test(l))).toEqual(["Breaks: plugin-hostd-contract (<< 0.27.0~)", "Replaces: plugin-hostd-contract (<< 0.27.0~)"]);
  });
});
