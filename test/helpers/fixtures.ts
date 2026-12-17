import { readFileSync } from 'node:fs';

/** The text of a fixture; `relativePath` is relative to `test/fixtures/`. */
export function readFixture(relativePath: string): string {
  return readFileSync(new URL(`../fixtures/${relativePath}`, import.meta.url), 'utf8');
}
