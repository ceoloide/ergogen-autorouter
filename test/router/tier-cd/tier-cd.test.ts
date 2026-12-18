import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { autoroute, verifyDsn, verifySes } from '../../../src/index.js';
import { loadBoard } from '../../../src/model/load.js';
import { pitchFor } from '../../../src/router/lattice.js';
import { parseSes } from '../../../src/ses/parse.js';
import { netNamed } from '../../fixtures/router/search/boards.js';
import { readFixture } from '../../helpers/fixtures.js';

const FIXTURES = readdirSync(new URL('../../fixtures/router/tier-cd/', import.meta.url)).filter((name) => name.endsWith('.dsn'));
const fixture = (name: string): string => readFixture(`router/tier-cd/${name}.dsn`);
/** A fixture takes up to about 100 passes over three lattices. */
const TIMEOUT = 60_000;

describe('from DSN to SES', () => {
  it.each(FIXTURES)('routes %s completely and without a violation, the same way every time', async (name) => {
    const dsn = readFixture(`router/tier-cd/${name}`);
    expect(verifyDsn(dsn).unrouted).toBeGreaterThan(0);
    const { ses, status, stoppedBy, diagnostics } = await autoroute(dsn);
    expect([status, stoppedBy, diagnostics]).toEqual(['complete', 'converged', []]);
    const report = verifySes(dsn, ses);
    expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
    expect((await autoroute(dsn)).ses).toBe(ses);
  }, TIMEOUT);
});

describe('a board that needs long necks and a channel that just fits two wires', () => {
  // W only passes the row of pads with a neck. A and B share a channel that is open on the lattice of a quarter of
  // the pitch only. Long necks start on the coarsest lattice, where A and B stay in conflict.
  const dsn = fixture('neck-then-gap');

  it('keeps the long necks on the finer lattices, and ends on the finest', async () => {
    const { board } = loadBoard(dsn);
    const { ses, stats } = await autoroute(dsn);
    expect(stats.pitchNm).toBe(pitchFor(4000, 16) * 100);
    const wires = parseSes(ses, board).content?.routed.wires ?? [];
    const necks = wires.filter(({ net, width }) => net === netNamed(board, 'W') && width < 10_000);
    expect(necks).toHaveLength(1);
  }, TIMEOUT);

  it('stays with one net missing if the lattice may not have so many nodes, without a violation', async () => {
    const { ses, status } = await autoroute(dsn, { maxLatticeNodes: 200_000 });
    const { unrouted, routerIntroduced } = verifySes(dsn, ses);
    expect([status, unrouted, routerIntroduced]).toEqual(['partial', 1, []]);
  }, TIMEOUT);
});

describe('a three-by-three pin field connected to two rows of surface pads', () => {
  it('escapes on a coarser lattice when the first reroute stalls under a tight effort limit', async () => {
    const dsn = fixture('pin-field');
    const effortLimit = 100_000;
    const { ses, status, stats } = await autoroute(dsn, { effortLimit });
    expect([status, stats.pitchNm]).toEqual(['complete', pitchFor(4200, 2) * 100]);
    expect(stats.expansions).toBeLessThanOrEqual(effortLimit);
    expect(verifySes(dsn, ses)).toMatchObject({ unrouted: 0, routerIntroduced: [] });
    expect((await autoroute(dsn, { effortLimit })).ses).toBe(ses);
  }, TIMEOUT);
});

describe('two wide nets that leave pads closer than their wires may be, through one channel', () => {
  // A and B leave pads 5.08 mm apart with wires that must be 5.25 mm apart, into a channel that fits two such wires.
  // Wires of full width from the two pads stay in conflict on every lattice. Long necks let them part before the channel.
  const dsn = fixture('wide-pair-from-close-pads');

  it('are connected on the lattice of half the pitch, after the pads near the places in conflict get long necks', async () => {
    const { board } = loadBoard(dsn);
    const { ses, status, stats } = await autoroute(dsn);
    expect([status, stats.pitchNm]).toEqual(['complete', pitchFor(52_500, 8) * 100]);
    const wires = parseSes(ses, board).content?.routed.wires ?? [];
    const necked = new Set(wires.filter(({ width }) => width < 40_000).map(({ net }) => net));
    expect(necked).toEqual(new Set([netNamed(board, 'A'), netNamed(board, 'B')]));
  }, TIMEOUT);
});

describe('nine nets on one layer that block each other', () => {
  // Rerouting only the nets in conflict leaves two of them in each other's way on every lattice. One pass that reroutes
  // all nets, at the price that history has put on the places in dispute, lets the others make room.
  it('are all connected on the lattice of half the pitch, after one pass that reroutes all of them', async () => {
    const { status, stats } = await autoroute(fixture('one-layer-tangle'));
    expect([status, stats.pitchNm]).toEqual(['complete', pitchFor(4500, 8) * 100]);
  }, TIMEOUT);
});
