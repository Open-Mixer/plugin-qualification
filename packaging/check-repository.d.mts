// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/** null when `pkg.repository.url` (git+ prefix aside) names `githubRepository`, or for the development fork
 * (Open-Mixer-dev) the repository it releases as (Open-Mixer, same name); the failure message otherwise.
 * PRE: `githubRepository` is <owner>/<repo>; `pkg` is a parsed package.json (repository may be absent).
 * POST: null or the one-line failure naming the field, the repository compared against and GITHUB_REPOSITORY; a malformed `githubRepository` throws a TypeError. */
export function checkRepository(pkg: { repository?: { url?: string } }, githubRepository: string): string | null;
