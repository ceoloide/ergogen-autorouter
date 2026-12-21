import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { autoroute, verifyDsn, verifySes } from '../../../src/index.js';
import type { NetId } from '../../../src/model/board.js';
import { loadBoard } from '../../../src/model/load.js';
import { columnOf, pitchFor } from '../../../src/router/lattice.js';
import { conflictsOf, recordConflict } from '../../../src/router/negotiate.js';
import type { PathStep, RoutedConnection } from '../../../src/router/routed.js';
import { parseSes } from '../../../src/ses/parse.js';
import { contextOf, netNamed } from '../../fixtures/router/search/boards.js';
import { readFixture } from '../../helpers/fixtures.js';

const FIXTURES = readdirSync(new URL('../../fixtures/router/tier-b/', import.meta.url)).filter((name) => name.endsWith('.dsn'));
const fixture = (name: string): string => readFixture(`router/tier-b/${name}.dsn`);

describe('from DSN to SES', () => {
  it.each(FIXTURES)('routes %s completely and without a violation, the same way every time', async (name) => {
    const dsn = readFixture(`router/tier-b/${name}`);
    expect(verifyDsn(dsn).unrouted).toBeGreaterThan(0);
    const { ses, status, stoppedBy, diagnostics } = await autoroute(dsn);
    expect([status, stoppedBy, diagnostics]).toEqual(['complete', 'converged', []]);
    const report = verifySes(dsn, ses);
    expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
    expect((await autoroute(dsn)).ses).toBe(ses);
  }, 60_000);
});

describe('a channel that just fits two wires', () => {
  // The finest class needs 400 um from wire to wire. The channel is 14 um wider than its two wires and three gaps.
  const dsn = fixture('exact-gap');

  it('is found on the lattice of a quarter of the pitch, if two nets only get in conflict on the others', async () => {
    const { stats } = await autoroute(dsn);
    expect(stats.pitchNm).toBe(pitchFor(4000, 16) * 100);
  }, 60_000);

  it('stays with one net if the lattice may not have so many nodes, without a violation', async () => {
    const { ses, status, stoppedBy } = await autoroute(dsn, { maxLatticeNodes: 50_000 });
    const { unrouted, routerIntroduced } = verifySes(dsn, ses);
    expect([status, stoppedBy, unrouted, routerIntroduced]).toEqual(['partial', 'converged', 1, []]);
  }, 60_000);
});

describe('a neck that leads straight to a via', () => {
  const dsn = fixture('neck-to-via');

  it('gives a wide net a way out where its wires are too wide for the layer of the pad', async () => {
    const { board } = loadBoard(dsn);
    const routed = parseSes((await autoroute(dsn)).ses, board).content?.routed;
    const wires = routed?.wires.filter(({ net }) => net === netNamed(board, 'A')) ?? [];
    expect(wires.map(({ layer, width }) => [layer, width < 7500])).toEqual([[0, true], [1, false]]);
    expect(routed?.vias).toHaveLength(1);
  });

  it('is in conflict only with what is too close to the neck or the via', () => {
    const context = contextOf(dsn);
    const { board, lattice, access, occupancy, profiles } = context;
    const [A, B] = [netNamed(board, 'A'), netNamed(board, 'B')];
    const origin = columnOf(lattice, 0, 0);
    const entry = access.entries.find(({ net, column }) => net === A && column === origin);
    if (entry === undefined) throw new Error('there must be an entry segment from the pad to the origin');
    const connectionOf = (net: NetId, steps: readonly PathStep[], startEntry: number | null): RoutedConnection => ({ net, steps, startEntry, endEntry: null, planeDrop: false });
    const down = connectionOf(A, [0, 1].map((layerSlot) => ({ layerSlot, column: origin })), entry.id);
    const aside = connectionOf(A, [{ layerSlot: 0, column: origin }, { layerSlot: 0, column: origin + 1 }], entry.id);
    // 686.4 um away. The via and the wire need 625 um between their centre lines, and two wires 700 um.
    const passing = connectionOf(B, Array.from({ length: 41 }, (_, index) => ({ layerSlot: 0, column: columnOf(lattice, index - 20, -6) })), null);
    occupancy.stamp({ net: B, connections: [passing] });

    occupancy.stamp({ net: A, connections: [down] });
    expect([occupancy.wire(profiles.wireOf(A), 0, origin), conflictsOf(context, down), conflictsOf(context, passing)]).toEqual([2, 0, 0]);
    recordConflict(context, down, true);
    expect(occupancy.history.wire(profiles.wireOf(A), 0, origin)).toBe(0);
    occupancy.unstamp({ net: A, connections: [down] });

    occupancy.stamp({ net: A, connections: [aside] });
    expect([conflictsOf(context, aside), conflictsOf(context, passing) > 0]).toEqual([2, true]);
  });
});

describe('a row of pads that a wide wire reaches but cannot pass', () => {
  it('is passed by one straight neck', async () => {
    const dsn = fixture('far-row');
    const { board } = loadBoard(dsn);
    const necks = parseSes((await autoroute(dsn)).ses, board).content?.routed.wires.filter(({ width }) => width < 10_000) ?? [];
    expect(necks).toHaveLength(1);
    const ys = necks[0]?.points.map(({ y }) => y) ?? [];
    expect([ys.length, Math.max(...ys) > -65_000, Math.min(...ys) < -65_000]).toEqual([2, true, true]);
    // The gap between two pads is 812.8 um.
    expect(necks[0]?.width).toBeLessThanOrEqual(8128 - 2 * 2540);
  });
});
