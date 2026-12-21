import { describe, expect, it, vi } from 'vitest';
import { EMPTY_WIRING } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { resolveRules } from '../../src/model/rules.js';
import { createRouteSession } from '../../src/router/route.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { readFixture } from '../helpers/fixtures.js';

interface Recorded {
  readonly k: number;
  readonly beside: boolean;
  readonly pass: number;
}

/** Every conflict that negotiation records, with the pass that the session reported last. */
const { recorded, at } = vi.hoisted(() => ({ recorded: [] as Recorded[], at: { pass: 0 } }));

vi.mock('../../src/router/negotiate.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/router/negotiate.js')>();
  return {
    ...original,
    recordConflict: (...args: Parameters<typeof original.recordConflict>): void => {
      const [context, , beside] = args;
      recorded.push({ k: context.lattice.k, beside, pass: at.pass });
      original.recordConflict(...args);
    },
  };
});

describe('the history of a conflict', () => {
  it('covers the tracks beside the wire on the first lattice, and on a finer one only once the conflicts stop going down', async () => {
    // Walls from the board edge to each pad: A and B must cross on the only layer, so the conflict never goes away.
    const { board } = loadBoard(readFixture('router/history/one-layer-crossing.dsn'));
    const limits = { seed: 1, maxPasses: 60, effortLimit: Infinity, timeLimitMs: null, maxLatticeNodes: Infinity };
    const session = createRouteSession(board, resolveRules(board), netConnectivity(board, EMPTY_WIRING), limits);
    await session.run({
      onProgress: ({ pass }) => {
        at.pass = pass;
      },
    });

    const first = recorded.filter(({ k }) => k === 4);
    expect(first.length).toBeGreaterThan(0);
    expect(first.every(({ beside }) => beside)).toBe(true);

    // The first lattice stagnates, and the session moves to a finer one.
    const finer = recorded.filter(({ k }) => k === 8);
    const widened = finer.findIndex(({ beside }) => beside);
    expect(widened).toBeGreaterThan(0);
    const [narrow, wide] = [finer.slice(0, widened), finer.slice(widened)];
    expect([narrow.every(({ beside }) => !beside), wide.every(({ beside }) => beside)]).toEqual([true, true]);
    // Many passes negotiate with the narrow history before the conflicts are taken to have stopped going down.
    const passesOf = (calls: readonly Recorded[]): number => new Set(calls.map(({ pass }) => pass)).size;
    expect(passesOf(narrow)).toBeGreaterThan(passesOf(first));
    expect(Math.min(...wide.map(({ pass }) => pass))).toBeGreaterThan(Math.max(...narrow.map(({ pass }) => pass)));
  }, 60_000);
});
