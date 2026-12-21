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
    ['wired', 'required-goal'],
    ['example', 'ergogen-corpus'],
    ['harvested', 'corpus-harvest'],
    ['left', 'corpus-split'],
    ['right', 'corpus-split'],
    ['diy', 'corpus-diy'],
    ['other', 'another'],
  ].map(([board_id, priority]) => ({ board_id, priority }));
  writeFileSync(join(root, 'boards', 'catalog.json'), JSON.stringify({ boards }));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const select = (set: string | undefined, selected: readonly string[] = []): string[] =>
    selectErgogenBoards({ flags: { 'ergogen-bench-dir': root, ...(set === undefined ? {} : { 'ergogen-set': set }) }, set: undefined, boards: selected, jobs: 1, out: root })
      .ids;

  it.each([
    ['required', ['wired']],
    ['secondary', ['example']],
    ['harvest', ['harvested']],
    ['split', ['left', 'right']],
    ['diy', ['diy']],
    ['gated', ['wired', 'harvested', 'left', 'right', 'diy']],
    ['all', ['wired', 'example', 'harvested', 'left', 'right', 'diy']],
  ])('selects the set %s by the priorities of the catalog, in catalog order', (set, ids) => {
    expect(select(set)).toEqual(ids);
  });

  it('selects all without a set, and only the boards given', () => {
    expect(select(undefined)).toEqual(select('all'));
    expect(select('split', ['right'])).toEqual(['right']);
  });

  it('names every set for one that does not exist', () => {
    expect(() => select('some')).toThrow(new UsageError('there is no ergogen-bench set "some", only required, secondary, harvest, split, diy, gated, all'));
    expect(() => select('split', ['wired'])).toThrow(new UsageError('there is no board "wired" in ergogen-bench'));
  });
});
