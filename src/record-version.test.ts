// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The version of a CLAP plugin in its record (plugin-qualification#155). The probe's output names none, so a new record
 * takes the one the plugin's own descriptor states, as the scan reads it; a plugin that states none has none in its record.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { clapMachine, settingsOfMachine } from "./clap-machine.support.js";
import { QualificationStore } from "./qualification-store.js";
import type { QualificationRecord } from "./qualification-record.js";
import { fileSha256, runSync } from "./qualify-sync.js";
import { fakeStore } from "./store-fake.support.js";

const scratch = mkdtempSync(join(tmpdir(), "record-version-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The records a sync writes on a machine whose two plugins state `version`; `rpm` answers as the package manager does. */
async function recordsOf(version: string, rpm: string): Promise<readonly QualificationRecord[]> {
  const m = clapMachine(scratch, ["org.example.one", "org.example.two"], version);
  const bin = mkdtempSync(join(scratch, "bin-"));
  for (const [name, body] of [["rpm", rpm], ["dpkg-query", "exit 1"]] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const env = { ...m.env, PATH: `${bin}${delimiter}${m.env["PATH"]!}` };
  const fake = fakeStore();
  await runSync(settingsOfMachine(m), { qualificationStore: new QualificationStore("user", { run: fake.run }), env, log: () => {} });
  expect(fake.user()).toHaveLength(2);
  return fake.user().map((r) => r.record);
}

describe("a new record of a CLAP plugin", () => {
  it("carries the version its descriptor states, to the letter, and the package that owns the file", async () => {
    const records = await recordsOf("1.4.2-rc1 (git)", "printf 'example\\t1.4.2\\t3.fc44\\tx86_64\\n'");
    for (const r of records) {
      expect(r.testedVersion).toBe("1.4.2-rc1 (git)");
      expect(r.package).toEqual({ format: "rpm", name: "example", version: "1.4.2", release: "3.fc44", distro: "fc44", arch: "x86_64" });
    }
  });

  it("has no version when the plugin states none, and a null package when none owns the file", async () => {
    for (const r of await recordsOf("", "exit 1")) {
      expect(r).not.toHaveProperty("testedVersion");
      expect(r.package).toBeNull();
    }
  });

  it.each([["after its scan", "OMX_PROBE_RUNNER", '[ "$1" = describe ] &&'], ["while it is scanned", "OMX_CLAP_QUALIFY", ""]])("has no version when the file is replaced %s: the text is of other bytes", async (_when, tool, only) => {
    const m = clapMachine(scratch, ["org.example.one"], "1.0");
    const file = join(m.clap, "multi.clap");
    const script = readFileSync(m.env[tool]!, "utf8");
    writeFileSync(m.env[tool]!, script.replace("#!/bin/sh\n", `#!/bin/sh\n${only} printf 'the bytes of version 2.0' > ${JSON.stringify(file)}\n`));
    const fake = fakeStore();
    const lines: string[] = [];
    await runSync(settingsOfMachine(m), { qualificationStore: new QualificationStore("user", { run: fake.run }), env: m.env, log: (l) => void lines.push(l) });
    expect(readFileSync(file, "utf8")).toBe("the bytes of version 2.0");
    expect(fake.user().map((r) => r.sha256)).toEqual([fileSha256(file)]);
    expect(fake.user()[0]!.record).not.toHaveProperty("testedVersion");
    expect(lines.join("\n")).toMatch(/states? no version/);
  });
});
