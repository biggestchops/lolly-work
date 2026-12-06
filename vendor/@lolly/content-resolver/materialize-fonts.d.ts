// SPDX-License-Identifier: MPL-2.0
// Types only. The vendored resolver names this module in a type position, and
// loads it only inside materializeInto() for a catalog that has font rows. Work
// reads roots through the resolver and never materialises with it, so the module
// and the engine rule it imports are not vendored.
export function holdPublicFonts(dest: string, sharedRoots: readonly string[]): void;
