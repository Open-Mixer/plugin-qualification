#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
//
// Check package.json's repository.url against the repository a workflow runs in. npm's provenance
// check refuses a publish when they differ (E422: "repository.url" expected to match the repository
// named by provenance) — this catches the mismatch on a pull request, before a tag ever reaches npm
// (openmixer/plugin-qualification#34: v0.20.2 named OpenMixer and npm refused it).
//
//   GITHUB_REPOSITORY=<owner>/<repo> node packaging/check-repository.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "@openmixer/omx-contract/entry";

// The development fork (Open-Mixer-dev, on the forge) publishes nothing to npm: its code releases as Open-Mixer/<same
// name>, so a run there is measured against that repository and the field is still checked on every forge run.
const DEV_OWNER = "Open-Mixer-dev/";
const RELEASE_OWNER = "Open-Mixer/";

/** null when `pkg.repository.url` (git+ prefix aside) names `githubRepository`, or for the development fork the
 * repository it releases as; the failure message otherwise.
 * PRE: `githubRepository` is <owner>/<repo>; `pkg` is a parsed package.json (repository may be absent).
 * POST: returns null or the one-line failure naming the field, the repository compared against and GITHUB_REPOSITORY;
 * the repository compared against is never the development fork's (a fork-owned url can never pass); reads nothing else. */
export function checkRepository(pkg, githubRepository) {
  if (typeof githubRepository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(githubRepository)) {
    throw new TypeError(`checkRepository: GITHUB_REPOSITORY is not <owner>/<repo>: ${JSON.stringify(githubRepository)}`);
  }
  const url = pkg.repository?.url ?? "";
  const released = githubRepository.startsWith(DEV_OWNER) ? RELEASE_OWNER + githubRepository.slice(DEV_OWNER.length) : githubRepository;
  if (released.startsWith(DEV_OWNER)) throw new Error(`checkRepository: POST: ${githubRepository} was compared as the development fork`);
  const want = `https://github.com/${released}.git`;
  const got = url.replace(/^git\+/, "");
  if (got === want) return null;
  return `package.json: "repository.url" is "${url}", expected to match "${want}" (GITHUB_REPOSITORY=${githubRepository})`;
}

if (isMain(import.meta.url)) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) {
    console.error("check-repository: GITHUB_REPOSITORY is not set");
    process.exit(2);
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const failure = checkRepository(pkg, repo);
  if (failure) {
    console.error(`check-repository: ${failure}`);
    process.exit(1);
  }
  console.log(`check-repository: repository.url names ${repo}`);
}
