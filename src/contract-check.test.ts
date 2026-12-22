// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, expect, it } from "vitest";
import { PostconditionError, ensure } from "./contract-check.js";

describe("ensure, the POST check", () => {
  it("returns when the condition holds", () => {
    expect(() => ensure(true, "f: x")).not.toThrow();
  });
  it("throws a PostconditionError naming the condition when it does not", () => {
    expect(() => ensure(false, "f: the result is positive")).toThrow(PostconditionError);
    expect(() => ensure(false, "f: the result is positive")).toThrow("POST broken: f: the result is positive");
  });
});
