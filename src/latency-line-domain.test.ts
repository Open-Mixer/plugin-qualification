// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The latency line is ONE fact (owner ruling 2026-12-21, contract single-definition status N1): the qualification domain's
 * scalar QUALIFICATION_LATENCY_LINE_MS, read by plugin-qualify (every record's and judged layer's latencyLineMs) and by the
 * console (its catalog's live/studio tier and its monitor insert budget). No copy of the number lives in this source: a
 * domain whose line moves moves every record plugin-qualify writes.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { OMX_CLAP_HOST_PROFILE, OPENMIXER_CONSOLE_PROFILE } from "./host-profiles.js";
import { judgedLayerOf } from "./judged-layer.js";
import * as line from "./judgement-line.js";
import { judgeProbeOutput } from "./probe-judge.js";
import { fixtureJson } from "./probe-output-fixtures.js";
import { readProbeOutput } from "./probe-output.js";
import { buildQualificationRecord, type QualificationRecord } from "./qualification-record.js";
import { init, parseQualificationDomain } from "./qualification-domain.js";
import "./qualification-domain-node.js";
import { INSTALLED_CONTRACT_DIR } from "./qualification-installed-dir.js";

const ITEM = "QUALIFICATION_LATENCY_LINE_MS";
const installed = (): Record<string, any> =>
  JSON.parse(readFileSync(join(INSTALLED_CONTRACT_DIR, "qualification", "qualification.json"), "utf8")) as Record<string, any>;

function recordOf(): QualificationRecord {
  const r = readProbeOutput(JSON.stringify(fixtureJson("success-msi")));
  if (!r.ok) throw new Error(r.problem);
  return buildQualificationRecord(judgeProbeOutput(r.output, [OPENMIXER_CONSOLE_PROFILE, OMX_CLAP_HOST_PROFILE]), { file: "x.probe.json", sha256: "0".repeat(64), bytes: 1 });
}

/** The installed domain with the line at `ms`, handed to the package as the domain in use. */
function lineAt(ms: number): void {
  const doc = installed();
  doc.components.schemas[ITEM]["x-value"] = ms;
  init(doc);
}

afterEach(() => {
  init(installed());
});

describe("the latency line is the qualification domain's one scalar", () => {
  it("the domain declares it once: a scalar in ms", () => {
    const item = installed().components.schemas[ITEM];
    expect(item, `${ITEM} is declared`).toBeDefined();
    expect([item["x-kind"], item["x-unit"], typeof item["x-value"]]).toEqual(["scalar", "ms", "number"]);
  });

  it("a record states the domain's line, and a domain at 7 ms writes 7 into the record and its judged layer", () => {
    const declared = installed().components.schemas[ITEM]["x-value"] as number;
    expect(recordOf().latencyLineMs).toBe(declared);
    lineAt(7);
    const rec = recordOf();
    expect(rec.latencyLineMs).toBe(7);
    const { latencyLineMs: _absent, ...old } = rec;
    const layer = judgedLayerOf(old as QualificationRecord, { machineClass: "x86-64", pin: { files: "a".repeat(64), layout: `omx-layout/1:${"b".repeat(64)}` } });
    if (!("envelope" in layer)) throw new Error("no judged layer");
    expect(layer.body.latencyLineMs, "a record from before the line falls back to the domain's").toBe(7);
  });

  it("the source holds no copy of the number", () => {
    expect(Object.keys(line)).not.toContain("LATENCY_LINE_MS");
    expect(line.LATENCY_LINE_ITEM).toBe(ITEM);
  });

  it("the parsed domain answers the scalar in its unit, and refuses a words read of it", () => {
    const d = parseQualificationDomain(installed(), "the tree's document");
    expect(d.scalar(ITEM, "ms")).toBe(installed().components.schemas[ITEM]["x-value"]);
    expect(() => d.words(ITEM)).toThrow(/QUALIFICATION_LATENCY_LINE_MS is no words item/);
    expect(() => d.scalar("QUALIFICATION_DEPTHS", "ms")).toThrow(/QUALIFICATION_DEPTHS is no scalar/);
  });

  it("a domain whose line is in another unit, or no scalar, is refused by the item", () => {
    const doc = installed();
    doc.components.schemas[ITEM]["x-unit"] = "s";
    init(doc);
    expect(() => line.latencyLineMs()).toThrow(/QUALIFICATION_LATENCY_LINE_MS is in "s"/);
    const none = installed();
    delete none.components.schemas[ITEM];
    init(none);
    expect(() => line.latencyLineMs()).toThrow(/has no item QUALIFICATION_LATENCY_LINE_MS/);
  });
});
