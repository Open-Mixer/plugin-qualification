// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/** The committed generated module, `src/host-extensions.generated.ts`. */
export const OUT: string;
/** The domain's name, its directory and its file's stem. */
export const OMX_CLAP_DOMAIN: string;
/** An omx-clap domain this package cannot use: absent, not valid, or without the item. */
export class OmxClapDomainError extends Error {
  constructor(place: string, reason: string);
}
/** The host object's extensions as the domain declares them. */
export interface DeclaredHostExtensions {
  readonly offered: readonly string[];
  readonly configured: readonly string[];
}
/** The file of the domain: the first OMX_CONTRACT_PATH directory that holds it, else the installed place's. */
export function omxClapDomainFile(env?: Readonly<Record<string, string | undefined>>): string;
/** The declared host extensions, read from `place`; throws an {@link OmxClapDomainError} naming the file. */
export function declaredHostExtensions(place?: string): DeclaredHostExtensions;
/** The generated module's text for the declared lists. */
export function hostExtensionsFile(declared: DeclaredHostExtensions): string;
