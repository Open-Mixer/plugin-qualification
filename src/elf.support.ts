// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/** What a test of an ELF binary's digest (`elf-load/1`, its loaded segments) needs: the file, and the tool that digests it. */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestContext } from "vitest";

/** The package's own `pin_digest`. Without it the tests run a stand-in, which reads no ELF file (`test-setup.ts`). */
export const PIN_DIGEST = join(dirname(fileURLToPath(import.meta.url)), "..", "native", "build", "pin_digest");

/** Skips the test by name where {@link PIN_DIGEST} is not built; on CI, which builds it, that is a failure. PRE: none. POST: none: the test goes on, is skipped, or fails. */
export function needsPinDigest(ctx: TestContext): void {
  if (existsSync(PIN_DIGEST)) return;
  if (process.env["CI"]) throw new Error("native/build/pin_digest is missing: CI builds it with make -C native deps all");
  ctx.skip("native/build/pin_digest is missing: make -C native pin_digest");
}

/**
 * A minimal ELF64 shared object: the header, one PT_LOAD program header covering itself and `code`, then `debug`, which no
 * segment maps. Two of one `code` and two `debug` are the same plugin by `elf-load/1` and two files by `file/1`.
 * PRE: none. POST: none: the file's bytes.
 */
export function elf(code: string, debug = ""): Buffer {
  const body = Buffer.from(code);
  const h = Buffer.alloc(64);
  h.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  h.writeUInt16LE(3, 16); // ET_DYN
  h.writeUInt16LE(62, 18); // x86-64
  h.writeUInt32LE(1, 20);
  h.writeBigUInt64LE(64n, 32); // e_phoff
  h.writeUInt16LE(64, 52);
  h.writeUInt16LE(56, 54); // e_phentsize
  h.writeUInt16LE(1, 56); // e_phnum
  h.writeUInt16LE(64, 58);
  const ph = Buffer.alloc(56);
  ph.writeUInt32LE(1, 0); // PT_LOAD
  ph.writeUInt32LE(5, 4); // R+X
  const loaded = BigInt(64 + 56 + body.length);
  ph.writeBigUInt64LE(loaded, 32); // p_filesz
  ph.writeBigUInt64LE(loaded, 40); // p_memsz
  ph.writeBigUInt64LE(0x1000n, 48);
  return Buffer.concat([h, ph, body, Buffer.from(debug)]);
}
