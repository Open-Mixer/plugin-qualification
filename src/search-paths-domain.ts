// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The default plugin search paths, read, never written: the LV2 and CLAP lists are plugin-hostd-protocol's domain
 * `search-paths` (contract.d/search-paths/search-paths.json, shipped by plugin-hostd-protocol-contract; items
 * SEARCH_PATHS_LV2 and SEARCH_PATHS_CLAP, each a sheet whose value holds the folders in the order they are searched). No
 * folder of either list is a literal of this package (CSD-02); the ratchet in search-paths-single.test.ts refuses one.
 * A leading `~` in a folder is the home of whoever reads the list.
 *
 * The library reads the installed place and nothing else; a CLI entry point reads `OMX_CONTRACT_PATH` through
 * {@link initSearchPathsFromEnv} (qualification-cli-start.ts), a test the directory its setup names. A domain that is not
 * there is refused by name.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensure } from "./contract-check.js";
import { INSTALLED_CONTRACT_DIR } from "./qualification-installed-dir.js";

/** The domain's name, its directory and its file's stem. */
export const SEARCH_PATHS_DOMAIN = "search-paths";

/** The kinds of list the domain declares. */
export type SearchPathKind = "lv2" | "clap";

/** A search-paths domain this package cannot use: absent, not valid, or without the list asked for. */
export class SearchPathsDomainError extends Error {
  /**
   * The error naming the domain's file and why it cannot be used.
   * PRE: `place` and `reason` are non-empty. POST: the message names both.
   */
  constructor(place: string, reason: string) {
    if (place === "" || reason === "") throw new TypeError("SearchPathsDomainError: a place and a reason");
    super(`domain "${SEARCH_PATHS_DOMAIN}" at ${place}: ${reason}`);
    this.name = "SearchPathsDomainError";
    ensure(this.message.includes(place), "SearchPathsDomainError: the message names the file");
  }
}

let dir: string | undefined;

/**
 * Reads the domain from another contract directory than the installed one; `undefined` goes back to it.
 * PRE: `contractDir` is undefined or a non-empty path.
 * POST: the next read is from `contractDir`, or from the installed place when it is undefined.
 */
export function initSearchPathsDomain(contractDir: string | undefined): void {
  if (contractDir === "") throw new TypeError("initSearchPathsDomain: an empty directory names none");
  dir = contractDir;
  ensure(dir === contractDir, "initSearchPathsDomain: the directory is the one named");
}

/**
 * The CLI start-up: the first directory of OMX_CONTRACT_PATH (a `:` list) that holds the domain; none leaves the installed place.
 * PRE: `env` is an environment object.
 * POST: the reads are from that directory when one holds the domain, else unchanged.
 */
export function initSearchPathsFromEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (env === null || typeof env !== "object") throw new TypeError("initSearchPathsFromEnv: env is an environment object");
  const list = (env.OMX_CONTRACT_PATH ?? "").split(":").filter((d) => d !== "");
  const holder = list.find((d) => existsSync(join(d, SEARCH_PATHS_DOMAIN, `${SEARCH_PATHS_DOMAIN}.json`)));
  if (holder !== undefined) initSearchPathsDomain(holder);
  ensure(holder === undefined || dir === holder, "initSearchPathsFromEnv: the holder is the directory read");
}

/**
 * The folders of one default search path, in the order they are searched, each as declared (a leading `~` kept).
 *
 * PRE: the domain is in the installed contract directory (or the one {@link initSearchPathsDomain} named).
 * POST: a non-empty list, or a {@link SearchPathsDomainError} naming the file.
 */
export function declaredSearchPath(kind: SearchPathKind): readonly string[] {
  const place = join(dir ?? INSTALLED_CONTRACT_DIR, SEARCH_PATHS_DOMAIN, `${SEARCH_PATHS_DOMAIN}.json`);
  let doc: { components?: { schemas?: Record<string, { "x-value"?: Record<string, unknown> }> } };
  try {
    doc = JSON.parse(readFileSync(place, "utf8"));
  } catch (e) {
    throw new SearchPathsDomainError(place, `not readable (${(e as Error).message})`);
  }
  const found = doc.components?.schemas?.[`SEARCH_PATHS_${kind.toUpperCase()}`]?.["x-value"]?.[kind];
  if (!Array.isArray(found) || found.length === 0 || !found.every((f) => typeof f === "string"))
    throw new SearchPathsDomainError(place, `has no list of folders for ${kind}`);
  return found as string[];
}

/**
 * One declared folder as `home` reads it: a leading `~` is `home`.
 * PRE: `folder` is non-empty.
 * POST: the folder with no leading `~`.
 */
export function inHome(folder: string, home: string): string {
  if (folder === "") throw new TypeError("inHome: an empty folder");
  const out = folder === "~" || folder.startsWith("~/") ? join(home, folder.slice(1)) : folder;
  ensure(!out.startsWith("~/") && out !== "~", "inHome: no leading ~ left");
  return out;
}
