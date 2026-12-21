import { describe, expect, it } from 'vitest';
import { type AutorouteResult, type RoutePhaseTimings, autoroute } from '../../src/index.js';
import { loadBoard } from '../../src/model/load.js';
import { boardMetrics } from '../../src/model/metrics.js';
import { readFixture } from '../helpers/fixtures.js';

const PHASES = ['parse', 'lattice', 'padAccess', 'negotiate', 'cleanup', 'verify', 'total'] as const satisfies readonly (keyof RoutePhaseTimings)[];
const TOLERANCE_MS = 1;

const crossing = readFixture('router/search/crossing.dsn');
const tree = readFixture('router/route/tree.dsn');

function timingsOf({ timings }: AutorouteResult): RoutePhaseTimings {
  if (timings === undefined) throw new Error('the result has no timings');
  return timings;
}

describe('timings', () => {
  it.each([crossing, tree])('has the seven phases, each within the total', async (dsn) => {
    const timings = timingsOf(await autoroute(dsn));
    expect(Object.keys(timings).sort()).toEqual([...PHASES].sort());
    for (const phase of PHASES) {
      expect(Number.isFinite(timings[phase])).toBe(true);
      expect(timings[phase]).toBeGreaterThanOrEqual(0);
      expect(timings[phase]).toBeLessThanOrEqual(timings.total + 1e-6);
    }
    const sum = PHASES.filter((phase) => phase !== 'total').reduce((all, phase) => all + timings[phase], 0);
    expect(sum).toBeLessThanOrEqual(timings.total + TOLERANCE_MS);
  });

  it('counts the lattice and the access of a board that was routed', async () => {
    const { lattice, padAccess, negotiate } = timingsOf(await autoroute(tree));
    expect([lattice > 0, padAccess > 0, negotiate > 0]).toEqual([true, true, true]);
  });

  it('does not change what is routed', async () => {
    const first = await autoroute(tree);
    const second = await autoroute(tree);
    expect(second.ses).toBe(first.ses);
    expect(second.stats).toEqual(first.stats);
    expect(second.report).toEqual(first.report);
    expect(second.board).toEqual(first.board);
  });
});

describe('board metrics', () => {
  it.each([
    [crossing, { nets: 2, routableNets: 2, layers: 2, routableLayers: 2, widthUm: 10_000, heightUm: 10_000 }],
    [tree, { nets: 6, routableNets: 5, layers: 2, routableLayers: 2, widthUm: 20_000, heightUm: 16_000 }],
  ])('are those of the fixture', async (dsn, expected) => {
    expect((await autoroute(dsn)).board).toEqual(expected);
  });

  it('take the extent from the copper of the pads if the board has no outline', () => {
    const board = loadBoard(crossing.replace(/ *\(boundary [^\n]*\n/, '')).board;
    expect(board.outline).toBeNull();
    // Pads at 1000 to 9000 µm and at 1000 to 9000 µm, with a radius of 400 µm.
    expect(boardMetrics(board)).toEqual({ nets: 2, routableNets: 2, layers: 2, routableLayers: 2, widthUm: 8800, heightUm: 8800 });
  });

  it('are 0 wide and high for a board with neither outline nor pads', () => {
    const board = loadBoard(crossing.replace(/ *\(boundary [^\n]*\n/, '')).board;
    expect(boardMetrics({ ...board, pads: [] })).toMatchObject({ widthUm: 0, heightUm: 0 });
  });
});
