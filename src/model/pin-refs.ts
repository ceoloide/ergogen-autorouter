import type { DsnPinRef } from '../dsn/document.js';

/**
 * Resolves `<ref>-<pin>`, where either part may contain `-`. Every `-` is tried; `lookup` returns undefined
 * unless `ref` is placed and its image has `pin`. If several splits are valid, one at a `-` outside quotes
 * wins, then the leftmost. Returns undefined if none is valid.
 */
export function resolvePinRef<T>(
  { text, segments }: DsnPinRef,
  lookup: (ref: string, pin: string) => T | undefined,
): T | undefined {
  let insideQuotes: T | undefined;
  let start = 0;
  for (const segment of segments) {
    const end = start + segment.text.length;
    for (let dash = text.indexOf('-', start); dash !== -1 && dash < end; dash = text.indexOf('-', dash + 1)) {
      const found = lookup(text.slice(0, dash), text.slice(dash + 1));
      if (found === undefined) continue;
      if (!segment.quoted) return found;
      insideQuotes ??= found;
    }
    start = end;
  }
  return insideQuotes;
}
