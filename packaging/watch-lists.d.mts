// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/** The declared system folders (plugin-hostd-protocol's domain search-paths), LV2 then CLAP, absolute, once each.
 * PRE: env is an environment object; installed is the contract directory read when env names none that holds the domain.
 * POST: a non-empty list of distinct absolute folders, or an Error naming the domain's file. */
export function watchedFolders(env?: NodeJS.ProcessEnv, installed?: string): string[];
/** One of the three outputs: --folders, --debian-triggers, --path-unit <template>.
 * PRE: argv is the command line without the program name.
 * POST: the text, ending in a newline; an Error on a usage it does not know. */
export function render(argv: string[], env?: NodeJS.ProcessEnv): string;
