// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
//
// The checked PRE and POST of the functions the n23 rename touched (Open-Mixer/plugin-qualification#37): each PRE is refused
// by a throw, each POST holds on the answer, and the three that no test named before (fixtureProvenance, admitUnderAdapter,
// machinePrecondition) are named here with what they answer.
import { describe, expect, it } from "vitest";
import { checkClapFloor } from "../packaging/check-clap-floor.mjs";
import { fixtureProvenance } from "./distributed-records.support.js";
import { ADAPTER_HOST, adapterCode, admitUnderAdapter, jackServersSeen, SPAWNED_ADMISSIONS, type AdmissionRuns } from "./host-admission.js";
import { splitPathFlags } from "./hostd-search-path.support.js";
import { VERSION } from "./judgement-line.js";
import { QualificationStore, SPAWNED_STORE, type StoreTool } from "./qualification-store.js";
import { machinePrecondition, machineRetry, timedOutLoading } from "./qualify-sync.js";
import { recordsPackageName } from "./records-package.js";
import { fakeStore } from "./store-fake.support.js";

describe("fixtureProvenance", () => {
  it("names the set, the class and the package recordsPackageName gives them", () => {
    const p = fixtureProvenance("rpi5", "zynthian");
    expect(p["set"]).toBe("zynthian");
    expect(p["hostClass"]).toBe("rpi5");
    expect((p["package"] as { name: string }).name).toBe(recordsPackageName("rpi5", "zynthian"));
  });
  it("refuses a word that is no directory level", () => {
    expect(() => fixtureProvenance("", "zynthian")).toThrow(/no directory word/);
    expect(() => fixtureProvenance("rpi5", "a/b")).toThrow(/no directory word/);
  });
});

describe("recordsPackageName", () => {
  it("refuses a word rpm and dpkg take in no package name", () => {
    expect(() => recordsPackageName("Rpi 5", "set")).toThrow(/no package-name word/);
    expect(() => recordsPackageName("rpi5", "")).toThrow(/no package-name word/);
  });
});

describe("admitUnderAdapter", () => {
  const noAdapter: AdmissionRuns = { modHost: SPAWNED_ADMISSIONS.modHost, jalv: SPAWNED_ADMISSIONS.jalv };
  it("answers nothing when the runs have no adapter", () => {
    expect(admitUnderAdapter("urn:x", noAdapter)).toBeUndefined();
  });
  it("records a run that itself broke as admissionFailed under the adapter's host, never a verdict", () => {
    const broken: AdmissionRuns = { ...noAdapter, adapter: () => { throw new Error("spawn failed"); } };
    const a = admitUnderAdapter("urn:x", broken);
    expect(a?.host).toBe(ADAPTER_HOST);
    expect(a?.measured).toBe(false);
    expect(a?.admitted).toBe(false);
    expect(a?.code).toBe(adapterCode(ADAPTER_HOST, "admissionFailed"));
  });
  it("refuses an empty plugin URI before any run", () => {
    let ran = false;
    const runs: AdmissionRuns = { ...noAdapter, adapter: () => { ran = true; return { installed: false, steps: [] }; } };
    expect(() => admitUnderAdapter("", runs)).toThrow(/a plugin URI is given/);
    expect(ran).toBe(false);
  });
});

describe("machinePrecondition and jackServersSeen", () => {
  it("names this version, then the servers' three fields", () => {
    const line = machinePrecondition({ JACK_DEFAULT_SERVER: "x" });
    expect(line.startsWith(`plugin-qualify ${VERSION} default=x jack2=`)).toBe(true);
    expect(line).toMatch(/ pipewire=/);
  });
  it("refuses no environment, and no shared-memory directory", () => {
    expect(() => machinePrecondition(null as never)).toThrow(/an environment is given/);
    expect(() => jackServersSeen({}, "")).toThrow(/shared-memory directory/);
  });
});

describe("machineRetry", () => {
  it("refuses an entry with no plugins list, or no clock", () => {
    expect(() => machineRetry({ plugins: undefined as never }, () => "")).toThrow(/plugins and a clock/);
    expect(() => machineRetry({ plugins: [] }, undefined as never)).toThrow(/plugins and a clock/);
  });
  it("answers no reason for an entry with no plugins, without reading the clock", () => {
    let read = 0;
    expect(machineRetry({ plugins: [] }, () => String(++read))).toBeUndefined();
    expect(read).toBe(0);
  });
});

describe("timedOutLoading", () => {
  it("is false for a pass with no run, and refuses runs with no grid", () => {
    expect(timedOutLoading([])).toBe(false);
    expect(() => timedOutLoading([{ judgment: { output: {} } } as never])).toThrow(/grid and steps/);
  });
});

describe("splitPathFlags", () => {
  it("takes the path flags out and keeps the rest in order", () => {
    const r = splitPathFlags(["--a", "--lv2-path", "/x:/y", "--b", "--clap-extra", "/c"]);
    expect(r.argv).toEqual(["--a", "--b"]);
    expect(r.lv2).toEqual(["/x", "/y"]);
    expect(r.clap).toEqual(["/c"]);
  });
  it("refuses a path flag left with no list", () => {
    expect(() => splitPathFlags(["--a", "--clap-path"])).toThrow(/names no directory list/);
  });
});

describe("checkClapFloor", () => {
  it("refuses anything but the two texts", () => {
    expect(() => checkClapFloor(undefined as never, "")).toThrow(/are texts/);
  });
});

describe("SPAWNED_STORE", () => {
  it("refuses a tool that is no store command before anything runs", () => {
    expect(() => SPAWNED_STORE("delete" as StoreTool, [])).toThrow(/no store command/);
  });
  it("says missing, with no exit status, for a command that is not installed", () => {
    const r = SPAWNED_STORE("read", ["counts"], undefined, { PATH: process.env["PATH"], PLUGIN_QUALIFICATION_DB: "/nonexistent/plugin-qualification-db" });
    expect(r.missing).toBe(true);
    expect(r.status).toBeNull();
  });
});

describe("fakeStore", () => {
  it("starts from the base it is given and no user record", () => {
    const s = fakeStore();
    expect(typeof s.run).toBe("function");
    expect(s.user()).toEqual([]);
  });
  it("refuses an empty base-refused code", () => {
    expect(() => fakeStore({ baseRefused: "" })).toThrow(/baseRefused/);
  });
});

describe("QualificationStore.recordAt", () => {
  it("refuses a cell that is no positive rate and quantum before the reader runs", () => {
    const fake = fakeStore();
    const store = new QualificationStore("user", { run: fake.run });
    const key = { sha256: "0".repeat(64), format: "clap", uri: "org.example.plate", offer: "", hostClass: "x86-64" };
    expect(() => store.recordAt(key as Parameters<QualificationStore["recordAt"]>[0], { rate: 0, quantum: 64 })).toThrow(/positive rate and quantum/);
    expect(() => store.recordAt(key as Parameters<QualificationStore["recordAt"]>[0], { rate: 48000, quantum: 1.5 })).toThrow(/positive rate and quantum/);
    expect(fake.calls).toEqual([]);
  });
});
