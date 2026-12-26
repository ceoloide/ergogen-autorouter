import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { UsageError } from '../../src/cli/args.js';
import { selectErgogenBoards } from '../../src/cli/bench/route.js';

describe('the sets of ergogen-bench', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ergogen-sets-')));
  mkdirSync(join(root, 'boards'));
  const boards = [
    ['ceoloide_corney_island_wired', 'required-goal'],
    ['ceoloide_mr_useful', 'corpus-harvest'],
    ['beekeeb_allium58_left', 'corpus-split'],
    ['beekeeb_allium58_right', 'corpus-split'],
    ['imchipwood_dumbpad', 'corpus-diy'],
    ['other_board', 'another'],
  ].map(([board_id, priority]) => ({ board_id, priority }));
  writeFileSync(join(root, 'boards', 'catalog.json'), JSON.stringify({ boards }));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const select = (dir: string, set: string | undefined, selected: readonly string[] = []): string[] =>
    selectErgogenBoards({ flags: { 'ergogen-bench-dir': dir, ...(set === undefined ? {} : { 'ergogen-set': set }) }, set: undefined, boards: selected, jobs: 1, out: dir })
      .ids;

  it.each([
    ['required', ['ceoloide_corney_island_wired']],
    ['harvest', ['ceoloide_mr_useful']],
    ['split', ['beekeeb_allium58_left', 'beekeeb_allium58_right']],
    ['diy', ['imchipwood_dumbpad']],
    ['gated', ['ceoloide_corney_island_wired', 'ceoloide_mr_useful', 'beekeeb_allium58_left', 'beekeeb_allium58_right', 'imchipwood_dumbpad']],
    ['all', ['ceoloide_corney_island_wired', 'ceoloide_mr_useful', 'beekeeb_allium58_left', 'beekeeb_allium58_right', 'imchipwood_dumbpad', 'other_board']],
  ])('selects the set %s by the priorities of the catalog, in catalog order', (set, ids) => {
    expect(select(root, set)).toEqual(ids);
  });

  it('selects all without a set, and only the boards given', () => {
    expect(select(root, undefined)).toEqual(select(root, 'all'));
    expect(select(root, 'split', ['beekeeb_allium58_right'])).toEqual(['beekeeb_allium58_right']);
  });

  it('names every catalog set when groups.json is absent', () => {
    expect(() => select(root, 'some')).toThrow(new UsageError('there is no ergogen-bench set "some", only required, harvest, split, diy, gated, all'));
    expect(() => select(root, 'secondary')).toThrow(new UsageError('there is no ergogen-bench set "secondary", only required, harvest, split, diy, gated, all'));
    expect(() => select(root, 'split', ['ceoloide_corney_island_wired'])).toThrow(new UsageError('there is no board "ceoloide_corney_island_wired" in ergogen-bench'));
  });

  it('resolves named groups from boards/groups.json in group order and validates board ids', () => {
    const grouped = realpathSync(mkdtempSync(join(tmpdir(), 'ergogen-groups-')));
    try {
      mkdirSync(join(grouped, 'boards'));
      writeFileSync(join(grouped, 'boards', 'catalog.json'), JSON.stringify({ boards }));
      writeFileSync(
        join(grouped, 'boards', 'groups.json'),
        JSON.stringify({
          schema_version: 1,
          groups: {
            smoke: { title: 'Smoke', category: 'cadence', boards: ['imchipwood_dumbpad', 'ceoloide_mr_useful'] },
            goal: { title: 'Goal', category: 'feature', boards: ['ceoloide_corney_island_wired'] },
            broken: { title: 'Broken', category: 'regression', boards: ['missing_board'] },
          },
        }),
      );
      expect(select(grouped, 'smoke')).toEqual(['imchipwood_dumbpad', 'ceoloide_mr_useful']);
      expect(select(grouped, 'smoke', ['ceoloide_mr_useful'])).toEqual(['ceoloide_mr_useful']);
      expect(select(grouped, 'goal')).toEqual(['ceoloide_corney_island_wired']);
      expect(select(grouped, 'split')).toEqual(['beekeeb_allium58_left', 'beekeeb_allium58_right']);
      expect(() => select(grouped, 'broken')).toThrow('boards/groups.json group "broken" references unknown board "missing_board"');
      expect(() => select(grouped, 'some')).toThrow(
        new UsageError('there is no ergogen-bench set "some", only groups (smoke, goal, broken) or catalog sets (required, harvest, split, diy, gated, all)'),
      );
    } finally {
      rmSync(grouped, { recursive: true, force: true });
    }
  });
});
