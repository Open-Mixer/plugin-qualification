// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The one POST check of this package's TypeScript (omx-contract's ratchet: a function's POST is checked in its body, and a
 * call whose name begins with `ensure` is a POST check). A broken POST is a defect of the function that states it, never an
 * input to refuse: it throws, naming the function and the condition.
 */

/** What a broken POST throws: the function and the condition that did not hold. */
export class PostconditionError extends Error {
  override readonly name = "PostconditionError";
}

/**
 * Holds a function's POST: returns when `holds`, throws otherwise.
 * PRE: none (`what` names the function and its condition, for the message).
 * POST: returns only when `holds` is true; else a {@link PostconditionError} naming `what` is thrown.
 */
export function ensure(holds: boolean, what: string): void {
  if (!holds) throw new PostconditionError(`POST broken: ${what}`);
}
