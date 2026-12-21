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
  readonly net: number;
  /** The steps of the connection. */
  readonly route: string;
}

/** Every conflict that negotiation records, with the pass that the session reported last. */
const { recorded, at } = vi.hoisted(() => ({ recorded: [] as Recorded[], at: { pass: 0 } }));

vi.mock('../../src/router/negotiate.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/router/negotiate.js')>();
  return {
    ...original,
    recordConflict: (...args: Parameters<typeof original.recordConflict>): void => {
      const [context, { net, steps }, beside] = args;
      const route = steps.map(({ layerSlot, column }) => `${layerSlot}:${column}`).join(' ');
      recorded.push({ k: context.lattice.k, beside, pass: at.pass, net, route });
      original.recordConflict(...args);
    },
  };
});

describe('the history of a conflict', () => {
  it('covers the tracks beside the wire on the first lattice, and on a finer one where its net takes the same route again', async () => {
    // A wall across the only layer leaves a gap that fits one wire, and A and B must both pass it, so the conflict never
    // goes away.
    const { board } = loadBoard(readFixture('router/history/one-gap.dsn'));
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

    // The first lattice stagnates, and the session moves to a finer one. There the history covers the track of the wire
    // only, unless it did not move the conflict at all: its net takes the same route as when the pass before recorded it.
    const finer = recorded.filter(({ k }) => k === 8);
    const isRepeated = ({ pass, net, route }: Recorded): boolean =>
      finer.some((before) => before.pass === pass - 1 && before.net === net && before.route === route);
    expect(finer.map(isRepeated)).toEqual(finer.map(({ beside }) => beside));
    expect([finer.some(({ beside }) => beside), finer.some(({ beside }) => !beside)]).toEqual([true, true]);
  }, 60_000);
});
