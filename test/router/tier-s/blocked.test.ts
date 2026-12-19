import { describe, expect, it } from 'vitest';
import { autoroute, verifySes } from '../../../src/index.js';
import { type Board, EMPTY_WIRING } from '../../../src/model/board.js';
import { loadBoard } from '../../../src/model/load.js';
import { resolveRules } from '../../../src/model/rules.js';
import { type RouteLimits, createRouteSession } from '../../../src/router/route.js';
import { netConnectivity } from '../../../src/verify/connectivity.js';
import { verifyBoard } from '../../../src/verify/verify.js';
import { netNamed } from '../../fixtures/router/search/boards.js';
import { blockedPocketBoard } from '../../fixtures/router/tier-s/boards.js';

/** Low enough that the lattice of the whole board has a pitch of 0.3 mm, and the region of the pocket still fits. */
const MAX_LATTICE_NODES = 250_000;
const LIMITS: RouteLimits = { seed: 1, maxPasses: 200, effortLimit: 400e6, timeLimitMs: null, maxLatticeNodes: MAX_LATTICE_NODES };
const connectivityOf = (derived: Board) => netConnectivity(derived, EMPTY_WIRING);

/** The copper of net R after `run`: with the regions refined, or after the attempts on the whole board alone. */
const copperOfR = async (board: Board, refines: boolean) => {
  const session = createRouteSession(board, resolveRules(board), connectivityOf(board), LIMITS, refines ? { connectivityOf } : {});
  await session.run({});
  return { session, copper: session.copper().filter(({ net }) => net === netNamed(board, 'R')) };
};

describe('a connection that the copper of another net cuts off in its region', { timeout: 60_000 }, () => {
  it('is routed with that net routed again', async () => {
    const { board } = loadBoard(blockedPocketBoard(850));
    const whole = await copperOfR(board, false);
    // On the whole board, R runs straight between its pads and P is missing.
    expect(verifyBoard(board, whole.session.wiring()).unrouted).toBe(1);
    expect(whole.copper.flatMap(({ wiring }) => wiring.wires.flatMap(({ points }) => points)).every(({ x }) => x < 1_470_000)).toBe(true);
    const refined = await copperOfR(board, true);
    const report = verifyBoard(board, refined.session.wiring());
    expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
    // R now goes around the pad of P, at x 148 mm.
    expect(refined.copper.flatMap(({ wiring }) => wiring.wires.flatMap(({ points }) => points)).some(({ x }) => x > 1_480_000)).toBe(true);
  });

  it('is routed by autoroute, and the SES verifies', async () => {
    const dsn = blockedPocketBoard(850);
    const result = await autoroute(dsn, { maxLatticeNodes: MAX_LATTICE_NODES });
    expect([result.status, result.report.routerIntroduced, result.diagnostics]).toEqual(['complete', [], []]);
    expect((await verifySes(dsn, result.ses)).unrouted).toBe(0);
  });

  it('leaves the other net as it was if that does not connect more', async () => {
    // No lattice passes this opening.
    const { board } = loadBoard(blockedPocketBoard(400));
    const whole = await copperOfR(board, false);
    const refined = await copperOfR(board, true);
    expect(verifyBoard(board, refined.session.wiring()).unrouted).toBe(1);
    expect(refined.copper).toEqual(whole.copper);
  });
});
