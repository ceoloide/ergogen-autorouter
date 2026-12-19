import { describe, expect, it } from 'vitest';
import { contains } from '../../src/geom/distance.js';
import { autoroute, createWorkerClient, verifyDsn, verifySes } from '../../src/index.js';
import { loadBoard } from '../../src/model/load.js';
import type { RouterContext } from '../../src/router/context.js';
import { pointOf } from '../../src/router/lattice.js';
import type { RoutedConnection } from '../../src/router/routed.js';
import { HARD_BLOCK, type SearchRequest, findPath } from '../../src/router/search.js';
import { parseSes } from '../../src/ses/parse.js';
import { InProcessWorker } from '../../src/worker/in-process.js';
import { PRICED, RANDOM_OPTIONS, type STACKS, cheapest, contextOf, costOf, endpointsOf, generator, netNamed, randomDsn } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

// Each board has a wall across it with a gap in each band of pads, on a layer of its own. A gap holds one wire, so
// every net crosses the wall on the layer of the gap in its band.
const FIXTURES = ['six-layers', 'eight-layers', 'ten-layers'] as const;
const fixture = (name: string): string => readFixture(`router/multilayer-gt4/${name}.dsn`);
/** The wall, in units. */
const WALL = { from: 78_000, to: 82_000 };
const TIMEOUT = 60_000;

/** The layer on which each net crosses the wall, by name, and the nets that do not cross it. */
function crossings(dsn: string, ses: string): { across: Record<string, string[]>; vias: Record<string, number> } {
  const { board } = loadBoard(dsn);
  const routed = parseSes(ses, board).content?.routed;
  if (routed === undefined) throw new Error('the SES does not parse');
  const across: Record<string, string[]> = {};
  const vias: Record<string, number> = {};
  const nameOf = (net: number | null): string => (net === null ? '' : (board.nets[net]?.name ?? ''));
  for (const { net, layer, points } of routed.wires) {
    const xs = points.map(({ x }) => x);
    if (Math.min(...xs) < WALL.from && Math.max(...xs) > WALL.to) (across[nameOf(net)] ??= []).push(board.layers[layer]?.name ?? '');
  }
  for (const { net } of routed.vias) vias[nameOf(net)] = (vias[nameOf(net)] ?? 0) + 1;
  return { across, vias };
}

describe('boards with more than four copper layers, from DSN to SES', () => {
  it.each(FIXTURES)('routes %s completely and without a violation, the same way every time and through the worker', async (name) => {
    const dsn = fixture(name);
    expect(verifyDsn(dsn).unrouted).toBeGreaterThan(0);
    const { ses, status, stoppedBy, diagnostics } = await autoroute(dsn);
    expect([status, stoppedBy, diagnostics]).toEqual(['complete', 'converged', []]);
    expect(verifySes(dsn, ses)).toMatchObject({ unrouted: 0, routerIntroduced: [] });
    expect((await autoroute(dsn)).ses).toBe(ses);
    expect((await createWorkerClient(new InProcessWorker()).route(dsn)).ses).toBe(ses);
  }, TIMEOUT);

  it.each<[string, readonly string[]]>([
    ['six-layers', ['F.Cu', 'In2.Cu', 'In3.Cu', 'B.Cu']],
    ['eight-layers', ['F.Cu', 'In1.Cu', 'In2.Cu', 'In3.Cu', 'In4.Cu', 'In5.Cu', 'In6.Cu', 'B.Cu']],
    ['ten-layers', ['F.Cu', 'In1.Cu', 'In2.Cu', 'In3.Cu', 'In4.Cu', 'In5.Cu', 'In6.Cu', 'In7.Cu', 'In8.Cu', 'B.Cu']],
  ])('crosses the wall of %s once on every routable layer, one net in each gap', async (name, routable) => {
    const dsn = fixture(name);
    const { across } = crossings(dsn, (await autoroute(dsn)).ses);
    expect(Object.keys(across).sort()).toEqual(routable.map((_, band) => `S${band + 1}`).sort());
    expect(Object.values(across).flat().sort()).toEqual([...routable].sort());
  }, TIMEOUT);

  it('connects GND and VCC of six-layers through their planes on the power layers', async () => {
    const dsn = fixture('six-layers');
    const { board } = loadBoard(dsn);
    expect(board.layers.filter(({ routable }) => !routable).map(({ name }) => name)).toEqual(['In1.Cu', 'In4.Cu']);
    const { across, vias } = crossings(dsn, (await autoroute(dsn)).ses);
    expect([across['GND'], across['VCC'], vias['GND'], vias['VCC']]).toEqual([undefined, undefined, 2, 2]);
  }, TIMEOUT);

  it('mirrors the pads of eight-layers that are on the back to B.Cu', () => {
    const { board } = loadBoard(fixture('eight-layers'));
    const back = board.layers.findIndex(({ name }) => name === 'B.Cu');
    const onBack = board.pads.filter(({ copper }) => copper.every(({ layer }) => layer === back)).map(({ ref }) => ref);
    expect(onBack).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8']);
  });
});

describe('a plane with several spans in each row of the lattice', () => {
  it('has exactly the nodes inside it', () => {
    const context = contextOf(fixture('six-layers'));
    const { board, lattice, access } = context;
    const plane = board.planes.findIndex(({ net }) => net === netNamed(board, 'GND'));
    const shape = board.planes[plane]?.shape;
    if (shape === undefined) throw new Error('there is no plane of GND');
    const columns = Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column);
    expect(columns.filter((column) => access.inPlane(plane, column))).toEqual(columns.filter((column) => contains(shape, pointOf(lattice, column))));
    // Four windows leave five spans in the middle row.
    const row = Math.floor(lattice.ny / 2) * lattice.nx;
    const spans = Array.from({ length: lattice.nx }, (_, ix) => access.inPlane(plane, row + ix)).filter((isIn, ix, all) => isIn && !all[ix - 1]);
    expect(spans).toHaveLength(5);
  });
});

describe('random boards with planes on many layers', () => {
  /** A plane of B on the last layer, and one of Wide on a middle layer. Both are routable. */
  const withPlanes = (dsn: string, layers: number): string =>
    dsn.replace(
      '(boundary',
      `(plane B (polygon L${layers - 1} 0 3000 500 7500 1000 6000 4000 3000 500)) (plane Wide (polygon L${layers >> 1} 0 1000 1000 7000 1500 6500 7000 1500 6000 1000 1000) (window (polygon L0 0 3000 3000 5000 3000 5000 4500 3000 3000))) (boundary`,
    );
  const stacks: readonly (typeof STACKS)[number][] = [
    ['signal', 'plane', 'signal', 'signal', 'plane', 'signal'],
    ['signal', 'signal', 'signal', 'signal', 'signal', 'signal', 'signal', 'signal'],
  ];

  it.each(stacks.map((stack, index) => ({ name: stack.join('-'), stack, seed: 20261290 + index })))('have the cheapest paths to them: $name', ({ stack, seed }) => {
    const random = generator(seed);
    let found = 0;
    for (let run = 0; run < 3; run++) {
      const context: RouterContext = contextOf(withPlanes(randomDsn(stack, random), stack.length), { ...RANDOM_OPTIONS, maxLatticeNodes: 2500 * stack.length });
      const { board, lattice } = context;
      for (const name of ['B', 'Wide']) {
        const net = netNamed(board, name);
        const [first = -1, second] = board.nets[net]?.pads ?? [];
        if (second === undefined) continue;
        const planes = board.planes.flatMap((plane, index) => (plane.net === net ? [{ kind: 'plane', plane: index } as const] : []));
        const request: SearchRequest = {
          net,
          sources: endpointsOf(context, second),
          targets: [...endpointsOf(context, first), ...planes],
          window: { ix0: lattice.ix0, iy0: lattice.iy0, ix1: lattice.ix0 + lattice.nx - 1, iy1: lattice.iy0 + lattice.ny - 1 },
          maxExpansions: Infinity,
        };
        for (const cost of [PRICED, HARD_BLOCK]) {
          const { connection }: { connection: RoutedConnection | null } = findPath(context, request, cost);
          expect(connection === null ? Infinity : costOf(context, connection, cost)).toBe(cheapest(context, request, cost));
          if (connection !== null) found += 1;
        }
      }
    }
    expect(found).toBeGreaterThan(2);
  }, 120_000);
});
