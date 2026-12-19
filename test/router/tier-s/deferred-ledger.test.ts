import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { readManifest, selectSet } from '../../../src/cli/bench/manifest.js';
import type { ParityLedger } from '../../../src/cli/bench/route.js';

const ledger = JSON.parse(readFileSync(new URL('../../../bench/deferred-ledger.json', import.meta.url), 'utf8')) as ParityLedger;

it('excuses only the four deferred-clean boards the operator approved', () => {
  expect(Object.keys(ledger).sort()).toEqual(['entries', 'schemaVersion']);
  expect(ledger.schemaVersion).toBe(1);
  expect(ledger.entries.map(({ board }) => board)).toEqual([
    'Aleste-520EX_aleste',
    'Own-Mailbox-Hardware_pierre',
    'RainbowFox_RainbowFox',
    'kitspace_Unifying',
  ]);
});

it('has entries in the parity ledger layout, each with a reason and an approval', () => {
  const deferredClean = new Set(selectSet(readManifest(), 'deferred-clean').map(({ id }) => id));
  for (const entry of ledger.entries) {
    expect(Object.keys(entry).sort()).toEqual(['approvedBy', 'board', 'reason']);
    expect(deferredClean.has(entry.board)).toBe(true);
    expect(entry.reason.trim()).not.toBe('');
    expect(entry.approvedBy.trim()).not.toBe('');
  }
});
