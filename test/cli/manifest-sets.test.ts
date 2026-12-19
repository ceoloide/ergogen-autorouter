import { describe, expect, it } from 'vitest';
import { type ManifestBoard, type SetName, isSetName, readManifest, selectSet } from '../../src/cli/bench/manifest.js';

describe('the sets of the committed manifest for the deferred boards', () => {
  const manifest = readManifest();
  const ids = (set: SetName): string[] => selectSet(manifest, set).map(({ id }) => id);

  it.each<[SetName, number]>([
    ['multilayer-gt4', 2],
    ['deferred-clean', 32],
    ['tier-s', 75],
    ['tier-s-clean', 31],
    ['tier-s-beat', 44],
  ])('has the set %s with %i boards', (set, size) => {
    expect(isSetName(set)).toBe(true);
    expect(selectSet(manifest, set)).toHaveLength(size);
  });

  it.each<[SetName, number]>([
    ['all', 1142],
    ['in-scope', 1066],
    ['parity', 996],
    ['beat', 70],
    ['deferred', 76],
    ['canary', 86],
    ['tier-a', 598],
    ['tier-b', 281],
    ['tier-c', 87],
    ['tier-d', 30],
    ['a-2l-noplane', 117],
    ['bc-2l-noplane', 47],
  ])('leaves the existing set %s at %i boards', (set, size) => {
    expect(selectSet(manifest, set)).toHaveLength(size);
  });

  it('selects each set by its definition', () => {
    const boards: readonly ManifestBoard[] = manifest.boards;
    const same = (set: SetName, includes: (board: ManifestBoard) => boolean): void => {
      expect(ids(set)).toEqual(boards.filter(includes).map(({ id }) => id));
    };
    same('multilayer-gt4', ({ dsnLayers }) => dsnLayers > 4);
    same('deferred-clean', ({ deferred, baselineClean }) => deferred && baselineClean);
    same('tier-s', ({ tier }) => tier === 'S');
    same('tier-s-clean', ({ tier, baselineClean }) => tier === 'S' && baselineClean);
    same('tier-s-beat', ({ tier, baselineClean }) => tier === 'S' && !baselineClean);
  });

  it('splits Tier S into the boards the baseline routed clean and the others, all of them deferred', () => {
    const clean = new Set(ids('tier-s-clean'));
    const beat = ids('tier-s-beat');
    expect(beat.some((id) => clean.has(id))).toBe(false);
    expect([...clean, ...beat].sort()).toEqual(ids('tier-s'));
    const deferred = new Set(ids('deferred'));
    for (const set of ['tier-s', 'multilayer-gt4', 'deferred-clean'] as const) {
      expect(ids(set).every((id) => deferred.has(id))).toBe(true);
    }
  });

  it('keeps the deferred sets out of the in-scope sets', () => {
    const inScope = new Set(ids('in-scope'));
    expect(ids('tier-s').some((id) => inScope.has(id))).toBe(false);
    expect(ids('deferred-clean').some((id) => inScope.has(id))).toBe(false);
  });
});
