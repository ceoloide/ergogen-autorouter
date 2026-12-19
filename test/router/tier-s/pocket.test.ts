import { afterEach, describe, expect, it, vi } from 'vitest';
import { autoroute, createWorkerClient, verifySes } from '../../../src/index.js';
import { type Board, EMPTY_WIRING, type Wiring } from '../../../src/model/board.js';
import { loadBoard } from '../../../src/model/load.js';
import { resolveRules } from '../../../src/model/rules.js';
import * as context from '../../../src/router/context.js';
import type { Lattice } from '../../../src/router/lattice.js';
import { type RouteLimits, createRouteSession } from '../../../src/router/route.js';
import { netConnectivity } from '../../../src/verify/connectivity.js';
import { verifyBoard } from '../../../src/verify/verify.js';
import { InProcessWorker } from '../../../src/worker/in-process.js';
import { netNamed } from '../../fixtures/router/search/boards.js';
import { pocketBoard } from '../../fixtures/router/tier-s/boards.js';

vi.mock('../../../src/router/context.js', async (original) => {
  const actual = await original<typeof context>();
  return { ...actual, createSearchScratch: vi.fn(actual.createSearchScratch) };
});

const DSN = pocketBoard();
const { board } = loadBoard(DSN);

/** The lattices that searches were given memory for, in order. */
const latticesSearched = (): Lattice[] => vi.mocked(context.createSearchScratch).mock.calls.map(([lattice]) => lattice);
const nodesOf = ({ nx, ny, layers }: Lattice): number => nx * ny * layers.length;

const LIMITS: RouteLimits = { seed: 1, maxPasses: 200, effortLimit: 400e6, timeLimitMs: null, maxLatticeNodes: 1.5e6 };

afterEach(() => {
  vi.mocked(context.createSearchScratch).mockClear();
});

// The board stands for a large Tier S board with a fine-pitch congestion in one place: `maxLatticeNodes` is cut down in
// proportion, so that the lattice of the whole board is coarse and the regions still fit.
describe('a board too large for a fine lattice', { timeout: 60_000 }, () => {
  it.each([
    { maxLatticeNodes: 1.5e6, k: 8 },
    { maxLatticeNodes: 6e6, k: 16 },
  ])('has the pocket routed on a lattice of fineness $k over its region alone', async ({ maxLatticeNodes, k }) => {
    const result = await autoroute(DSN, { maxLatticeNodes });
    expect([result.status, result.report.routerIntroduced, result.diagnostics]).toEqual(['complete', [], []]);
    const [global, ...regions] = latticesSearched();
    if (global === undefined) throw new Error('nothing was searched');
    // The whole board was routed on one coarse lattice, then the pocket on a fine one that holds only its region.
    expect(regions.map((lattice) => lattice.k)).toEqual([k]);
    expect(latticesSearched().every((lattice) => nodesOf(lattice) <= maxLatticeNodes)).toBe(true);
    const [region] = regions;
    // It spans less than a tenth of the board along x.
    expect(region !== undefined && region.pitch < global.pitch && region.nx * region.pitch < (global.nx * global.pitch) / 10).toBe(true);
    expect(result.stats.pitchNm).toBe((region?.pitch ?? 0) * 100);
    expect((await verifySes(DSN, result.ses)).unrouted).toBe(0);
  });

  it('routes the same through the worker protocol', async () => {
    const direct = await autoroute(DSN, { maxLatticeNodes: 1.5e6 });
    expect((await createWorkerClient(new InProcessWorker()).route(DSN, { maxLatticeNodes: 1.5e6 })).ses).toBe(direct.ses);
  });

  it('is not refined without a way to tell the connectivity, and leaves the pocket out', async () => {
    const session = createRouteSession(board, resolveRules(board), netConnectivity(board, EMPTY_WIRING), LIMITS);
    await session.run({});
    expect(verifyBoard(board, session.wiring()).unrouted).toBe(2);
    expect(new Set(latticesSearched().map(({ pitch }) => pitch)).size).toBe(1);
  });
});

describe('a session that refined a region', { timeout: 60_000 }, () => {
  const refined = async (): Promise<ReturnType<typeof createRouteSession>> => {
    const connectivityOf = (derived: Board) => netConnectivity(derived, EMPTY_WIRING);
    const session = createRouteSession(board, resolveRules(board), connectivityOf(board), LIMITS, { connectivityOf });
    await session.run({});
    return session;
  };
  /** The indices of the wires of the net that run inside the pocket. */
  const inPocket = (wiring: Wiring, net: string): number[] =>
    wiring.wires.flatMap(({ net: own, points }, index) =>
      own === netNamed(board, net) && points.some(({ x, y }) => x > 2_950_000 && x < 3_050_000 && y > 500_000 && y < 600_000) ? [index] : [],
    );

  it('cleans and orders its copper the same every time', async () => {
    const session = await refined();
    const wiring = session.wiring();
    expect(session.wiring()).toEqual(wiring);
    expect(verifyBoard(board, wiring).unrouted).toBe(0);
    expect(wiring.wires.every(({ origin }) => origin === 'router')).toBe(true);
    // The copper of each connection, of the whole board and of the region, is still known.
    expect(new Set(session.copper().map(({ net }) => board.nets[net]?.name))).toEqual(new Set(['L', 'M', 'N', 'P', 'Q']));
  });

  it('drops a connection that was routed in the region, and only that one', async () => {
    const session = await refined();
    const before = session.wiring();
    const [index] = inPocket(before, 'P');
    expect(index).toBeDefined();
    expect(session.drop([{ kind: 'wire', index: index ?? -1 }])).toBe(1);
    const after = session.wiring();
    expect(inPocket(after, 'P')).toEqual([]);
    expect(inPocket(after, 'Q').length).toBeGreaterThan(0);
    const report = verifyBoard(board, after);
    expect([report.unrouted, report.routerIntroduced]).toEqual([1, []]);
    expect(() => session.drop([{ kind: 'via', index: after.vias.length }])).toThrow(RangeError);
  });
});
