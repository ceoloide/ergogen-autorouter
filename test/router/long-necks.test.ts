import { describe, expect, it, vi } from 'vitest';
import { autoroute, verifySes } from '../../src/index.js';
import { loadBoard } from '../../src/model/load.js';
import { pitchFor } from '../../src/router/lattice.js';
import { readFixture } from '../helpers/fixtures.js';

/** The pass that the session reported last, and the long necks of each access that the session built. */
const { at, necks } = vi.hoisted(() => ({ at: { pass: 0 }, necks: [] as ReadonlySet<number>[] }));

vi.mock('../../src/router/negotiate.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/router/negotiate.js')>();
  return {
    ...original,
    // In every pass, a long neck could relieve the conflict of only one of two nets: of the other one in the next pass.
    crowdedPadsOf: (...args: Parameters<typeof original.crowdedPadsOf>): ReturnType<typeof original.crowdedPadsOf> => {
      const [, { net }] = args;
      return (at.pass + net) % 2 === 0 ? original.crowdedPadsOf(...args) : [];
    },
  };
});

vi.mock('../../src/router/access.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/router/access.js')>();
  return {
    ...original,
    buildAccess: (...args: Parameters<typeof original.buildAccess>): ReturnType<typeof original.buildAccess> => {
      necks.push(new Set(args[4]));
      return original.buildAccess(...args);
    },
  };
});

describe('the long necks of a lattice that stagnates', () => {
  it('go to the pads near a conflict in any pass since the conflicts were last at their fewest, not only in the last one', async () => {
    // A and B leave pads 5.08 mm apart with wires that must be 5.25 mm apart, into a channel that fits two such wires.
    // They stay in conflict on every lattice unless both pads get long necks.
    const dsn = readFixture('router/tier-cd/wide-pair-from-close-pads.dsn');
    const { board } = loadBoard(dsn);
    const { ses, status, stats } = await autoroute(dsn, {
      onProgress: ({ pass }) => {
        at.pass = pass;
      },
    });
    const near = board.pads.filter(({ pin }) => pin === 'a1' || pin === 'b1').map(({ id }) => id);
    expect(necks.find((pads) => pads.size > 0)).toEqual(new Set(near));
    expect([status, stats.pitchNm]).toEqual(['complete', pitchFor(52_500, 8) * 100]);
    expect(verifySes(dsn, ses)).toMatchObject({ unrouted: 0, routerIntroduced: [] });
  }, 60_000);
});
