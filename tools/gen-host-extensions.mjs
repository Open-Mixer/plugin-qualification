#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/*
 * gen-host-extensions.mjs: `src/host-extensions.generated.ts`, the CLAP host object's extensions as plain data.
 *
 * They are the item OMX_CLAP_HOST_EXTENSIONS of omx-clap's domain omx-clap (contract.d/omx-clap/omx-clap.json, shipped by
 * omx-clap-contract), a sheet whose value holds `offered` (what the library's host object offers every plugin, in its
 * order) and `configured` (what omx-clap-host turns on beyond them). omx-clap renders its header from the same item; this
 * package keeps no list of its own (CSD-07). src/host-profiles.ts reaches a public subpath that must bundle for a
 * browser, so it cannot read the file: it imports this generated module instead, committed and checked identical, as
 * src/dsp-rates.generated.ts is.
 *
 * The domain is the first directory of OMX_CONTRACT_PATH (a ':' list) that holds it, else the installed contract directory.
 *
 *   node tools/gen-host-extensions.mjs --check   # exit 1 if the committed file is stale, 2 if the domain is absent
 *   node tools/gen-host-extensions.mjs --write   # (re)write the committed file; the domain is required
 *   node tools/gen-host-extensions.mjs --build   # --write when the domain is found, else keep the committed file
 *   node tools/gen-host-extensions.mjs --check-if-present   # --check where the domain is found, else say so and pass (the container job runs --check)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '@openmixer/omx-contract/entry';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const OUT = join(PKG, 'src/host-extensions.generated.ts');
const INSTALLED_CONTRACT_DIR = '/usr/share/omx-contract/contract.d';

/** The domain's name, its directory and its file's stem. */
export const OMX_CLAP_DOMAIN = 'omx-clap';

/** An omx-clap domain this package cannot use: absent, not valid, or without the item. */
export class OmxClapDomainError extends Error {
  /**
   * The error naming the domain's file and why it cannot be used.
   * PRE: `place` and `reason` are non-empty. POST: the message names both.
   */
  constructor(place, reason) {
    if (!place || !reason) throw new TypeError('OmxClapDomainError: a place and a reason');
    super(`domain "${OMX_CLAP_DOMAIN}" at ${place}: ${reason}: install the omx-clap-contract that declares OMX_CLAP_HOST_EXTENSIONS`);
    this.name = 'OmxClapDomainError';
    if (!this.message.includes(place)) throw new Error('OmxClapDomainError: POST: the message names the file');
  }
}

/**
 * The file of the domain: the first OMX_CONTRACT_PATH directory that holds it, else the installed place's.
 * PRE: env is an environment object.
 * POST: a path ending in omx-clap/omx-clap.json (it may not exist: the reader refuses that by name).
 */
export function omxClapDomainFile(env = process.env) {
  if (env === null || typeof env !== 'object') throw new TypeError('omx-clap domain: env is an environment object');
  const rel = join(OMX_CLAP_DOMAIN, `${OMX_CLAP_DOMAIN}.json`);
  const holder = (env.OMX_CONTRACT_PATH ?? '').split(':').filter((d) => d !== '').find((d) => existsSync(join(d, rel)));
  const file = join(holder ?? INSTALLED_CONTRACT_DIR, rel);
  if (!file.endsWith(rel)) throw new Error("omxClapDomainFile: POST: a path of the domain's file");
  return file;
}

const ID = /^[a-z][a-z0-9.-]*(\/[0-9]+)?$/;
/**
 * Whether `v` is a non-empty list of distinct extension ids.
 * PRE: none. POST: none: a predicate, true only for such a list.
 */
function isIds(v) {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && ID.test(x)) && new Set(v).size === v.length;
}

/**
 * The declared host extensions, read from `place`.
 * PRE: place names a readable omx-clap domain document.
 * POST: two frozen, non-empty lists of distinct extension ids with nothing in both, or an OmxClapDomainError naming the file.
 */
export function declaredHostExtensions(place = omxClapDomainFile()) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(place, 'utf8'));
  } catch (e) {
    throw new OmxClapDomainError(place, `not readable (${e.message})`);
  }
  const value = doc.components?.schemas?.OMX_CLAP_HOST_EXTENSIONS?.['x-value'];
  const offered = value?.offered;
  const configured = value?.configured;
  if (!isIds(offered) || !isIds(configured)) throw new OmxClapDomainError(place, 'has no OMX_CLAP_HOST_EXTENSIONS with offered and configured lists of extension ids');
  if (offered.some((e) => configured.includes(e))) throw new OmxClapDomainError(place, 'an extension is both offered and configured');
  return { offered: Object.freeze([...offered]), configured: Object.freeze([...configured]) };
}

/**
 * The generated module's text for the declared lists.
 * PRE: both lists are non-empty lists of extension ids.
 * POST: the text holds every id of both lists.
 */
export function hostExtensionsFile({ offered, configured }) {
  if (!isIds(offered) || !isIds(configured)) throw new TypeError('hostExtensionsFile: PRE: two lists of extension ids');
  const list = (ids) => ids.map((e) => `  ${JSON.stringify(e)},\n`).join('');
  const text =
    `// SPDX-License-Identifier: GPL-3.0-or-later\n` +
    `// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>\n` +
    `//\n` +
    `// GENERATED by tools/gen-host-extensions.mjs from omx-clap's item OMX_CLAP_HOST_EXTENSIONS: do not hand-edit.\n` +
    `//\n` +
    `// Regenerate: node tools/gen-host-extensions.mjs --write\n` +
    `// Verify:     node tools/gen-host-extensions.mjs --check\n` +
    `\n` +
    `/** The extensions omx-clap's host object offers every plugin, in its order. */\n` +
    `export const DECLARED_OFFERED: readonly string[] = Object.freeze([\n${list(offered)}]);\n` +
    `\n` +
    `/** The extensions omx-clap-host turns on beyond them. */\n` +
    `export const DECLARED_CONFIGURED: readonly string[] = Object.freeze([\n${list(configured)}]);\n`;
  if (![...offered, ...configured].every((e) => text.includes(JSON.stringify(e)))) throw new Error('hostExtensionsFile: POST: every id written');
  return text;
}

/**
 * The command line: one of the four modes.
 * PRE: none (a word that is not a mode prints the usage and exits 2).
 * POST: after --write, and after --build with the domain there, the committed file is the domain's text.
 */
function main() {
  const mode = process.argv[2];
  if (!['--check', '--check-if-present', '--write', '--build'].includes(mode)) {
    console.error('usage: node tools/gen-host-extensions.mjs --check|--check-if-present|--write|--build');
    process.exit(2);
  }
  const file = omxClapDomainFile();
  if (!existsSync(file)) {
    if (mode === '--build' || mode === '--check-if-present') {
      console.log(`gen-host-extensions: omx-clap's domain not found, ${mode === '--build' ? `keeping the committed ${OUT}` : 'not checked here'}`);
      return;
    }
    console.error(`gen-host-extensions: no omx-clap domain at ${file}. Install omx-clap-contract or set OMX_CONTRACT_PATH.`);
    process.exit(2);
  }
  const content = hostExtensionsFile(declaredHostExtensions(file));
  const onDisk = existsSync(OUT) ? readFileSync(OUT, 'utf8') : undefined;
  if (mode === '--check' || mode === '--check-if-present') {
    if (onDisk !== content) {
      console.error(`gen-host-extensions: ${OUT} is stale against ${file}: run with --write`);
      process.exit(1);
    }
    console.log('gen-host-extensions: up to date');
    return;
  }
  if (onDisk !== content) writeFileSync(OUT, content);
  if (readFileSync(OUT, 'utf8') !== content) throw new Error("gen-host-extensions: POST: the file is the domain's text");
  console.log(`gen-host-extensions: ${onDisk === content ? 'up to date' : 'wrote'} ${OUT} from ${file}`);
}

if (isMain(import.meta.url)) main();
