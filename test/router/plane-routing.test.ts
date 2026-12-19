import { describe, expect, it } from 'vitest';
import { contains, intersects } from '../../src/geom/distance.js';
import type { Point } from '../../src/geom/point.js';
import { circle } from '../../src/geom/shapes.js';
import { type Board, EMPTY_WIRING, type Via, type Wire, type Wiring } from '../../src/model/board.js';
import { resolveRules } from '../../src/model/rules.js';
import { cleanupWiring } from '../../src/router/cleanup.js';
import type { RouterContext } from '../../src/router/context.js';
import { pointOf } from '../../src/router/lattice.js';
import { conflictsOf } from '../../src/router/negotiate.js';
import { DEFAULT_SEED } from '../../src/router/net-order.js';
import { planeContains, viaPlaneLayers } from '../../src/router/planes.js';
import { type RoutedConnection, type RoutedNet, copperOf, toWiring } from '../../src/router/routed.js';
import { createRouteSession } from '../../src/router/route.js';
import { type Endpoint, HARD_BLOCK, type SearchRequest, VIA_COST, findPath } from '../../src/router/search.js';
import { viaLegal, wireLegal } from '../../src/router/static-maps.js';
import { type Remainder, type TreeSearch, fixedEndpoints, growTree } from '../../src/router/tree.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { PRICED, RANDOM_OPTIONS, STACKS, cheapest, contextOf, costOf, endpointsOf, generator, netNamed, padNamed, randomDsn } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const fixture = (name: string): string => readFixture(`router/plane-routing/${name}.dsn`);

const everywhere = ({ lattice: { ix0, iy0, nx, ny } }: RouterContext): SearchRequest['window'] => ({ ix0, iy0, ix1: ix0 + nx - 1, iy1: iy0 + ny - 1 });

const columnsOf = ({ lattice }: RouterContext): number[] => Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column);

/** The request to lead a pad to every plane of its net. */
function toPlanes(context: RouterContext, pin: string): SearchRequest {
  const { id, net } = padNamed(context.board, pin);
  const targets = context.board.planes.flatMap((plane, index) => (plane.net === net ? [{ kind: 'plane', plane: index } as const] : []));
  return { net: net ?? -1, sources: endpointsOf(context, id), targets, window: everywhere(context), maxExpansions: Infinity };
}

function found(context: RouterContext, request: SearchRequest): RoutedConnection {
  const { connection } = findPath(context, request, HARD_BLOCK);
  if (connection === null) throw new Error('there must be a path');
  return connection;
}

const dropAt = ({ steps, planeDrop }: RoutedConnection): number => {
  const column = steps.at(-1)?.column;
  if (!planeDrop || column === undefined) throw new Error('the connection must end with a via into a plane');
  return column;
};

describe('a path to a plane', () => {
  it.each(['power-plane', 'wide-wire', 'three-layers', 'four-layers'])('ends with a via on the front, next to the pad: %s', (name) => {
    const context = contextOf(fixture(name));
    const { board, lattice } = context;
    const connection = found(context, toPlanes(context, 'g1'));
    const at = pointOf(lattice, dropAt(connection));
    expect(new Set(connection.steps.map(({ layerSlot }) => layerSlot))).toEqual(new Set([0]));
    expect([connection.endEntry, planeContains(board, netNamed(board, 'GND'), board.planes[0]?.layer ?? -1, at)]).toEqual([null, true]);
    const { wires, vias } = copperOf(context, { net: connection.net, connections: [connection] });
    expect([wires.map(({ layer }) => layer), vias.map((via) => via.at)]).toEqual([[0], [at]]);
    // Not farther than a via of its own net has to be from the pad.
    expect(connection.steps.length).toBeLessThan(20);
  });

  it('needs no place for a wire where the via meets the plane', () => {
    const context = contextOf(fixture('wide-wire'));
    const { maps, profiles } = context;
    const net = netNamed(context.board, 'GND');
    expect(profiles.wire[profiles.wireOf(net)]?.width ?? 0).toBeGreaterThan(profiles.via[profiles.viaOf(net)]?.diameter ?? Infinity);
    const request = toPlanes(context, 'g1');
    expect(findPath(context, { ...request, targets: endpointsOf(context, padNamed(context.board, 'g2').id) }, HARD_BLOCK).connection).toBeNull();
    const column = dropAt(found(context, request));
    expect([viaLegal(maps, net, profiles.viaOf(net), column), wireLegal(maps, net, profiles.wireOf(net), 1, column)]).toEqual([true, false]);
  });

  it('may end with a via that only touches the plane', () => {
    const context = contextOf(fixture('edge-of-plane'));
    const { board, maps, profiles, lattice } = context;
    const net = netNamed(board, 'GND');
    const inside = columnsOf(context).filter((column) => planeContains(board, net, 1, pointOf(lattice, column)) && viaLegal(maps, net, profiles.viaOf(net), column));
    expect(inside).toEqual([]);
    expect(viaPlaneLayers(board, net, pointOf(lattice, dropAt(found(context, toPlanes(context, 'g1')))), 3000)).toEqual([1]);
  });

  it('ends at a node in the plane if that is on the same layer, or where an entry segment ends in it', () => {
    const onFront = contextOf(readFixture('router/planes/four-layers.dsn'));
    const back = onFront.board.planes.findIndex(({ layer }) => layer === 3);
    const { steps, planeDrop } = found(onFront, { ...toPlanes(onFront, 'g2'), targets: [{ kind: 'plane', plane: back }] });
    expect([planeDrop, steps.at(-1)?.layerSlot]).toEqual([false, 3]);
    expect(planeContains(onFront.board, netNamed(onFront.board, 'GND'), 3, pointOf(onFront.lattice, steps.at(-1)?.column ?? -1))).toBe(true);

    const necked = contextOf(readFixture('router/planes/necked-to-plane.dsn'));
    const meeting = found(necked, toPlanes(necked, 'g1'));
    expect([meeting.steps.length, meeting.startEntry === null, meeting.endEntry, meeting.planeDrop]).toEqual([1, false, null, false]);
  });

  it('pays for the via, and for the nets that are in its way', () => {
    const context = contextOf(fixture('power-plane'));
    const { profiles, occupancy } = context;
    const request = toPlanes(context, 'g1');
    const connection = found(context, request);
    const other = netNamed(context.board, 'B');
    const step = { layerSlot: 0, column: dropAt(connection) };
    const before = costOf(context, connection, HARD_BLOCK);
    expect(before).toBe(cheapest(context, request, HARD_BLOCK));
    expect(before).toBeGreaterThan(VIA_COST);

    // A via of another net right there. With hard blocks the path goes elsewhere, and at a price it is a conflict.
    occupancy.stamp({ net: other, connections: [{ net: other, steps: [step], startEntry: null, endEntry: null, planeDrop: true }] });
    expect(occupancy.via(profiles.viaOf(request.net), step.column)).toBe(1);
    expect(costOf(context, connection, HARD_BLOCK)).toBe(Infinity);
    expect(dropAt(found(context, request))).not.toBe(step.column);
    occupancy.stamp({ net: request.net, connections: [{ ...connection, steps: [step], startEntry: null }] });
    expect(conflictsOf(context, { ...connection, steps: [step], startEntry: null })).toBe(1);
  });

  it('cannot lead to a plane of another net, or to one that does not exist', () => {
    const context = contextOf(fixture('four-layers'));
    const vcc = context.board.planes.findIndex(({ net }) => net === netNamed(context.board, 'VCC'));
    for (const plane of [vcc, 2, -1]) {
      expect(() => findPath(context, { ...toPlanes(context, 'g1'), targets: [{ kind: 'plane', plane }] }, HARD_BLOCK)).toThrow(RangeError);
    }
  });

  it('is not searched for if the plane is outside the window', () => {
    const context = contextOf(fixture('edge-of-plane'));
    const request = toPlanes(context, 'g1');
    const { ix0, iy0, iy1 } = request.window;
    expect(findPath(context, { ...request, window: { ix0, iy0, iy1, ix1: ix0 + 40 } }, HARD_BLOCK)).toEqual({ connection: null, expansions: 0 });
  });
});

describe('random boards with planes', () => {
  /** A plane of B, and one with a window of the net whose wires are wider than its vias. They overlap. */
  const withPlanes = (dsn: string, layers: number): string =>
    dsn.replace(
      '(boundary',
      `(plane B (polygon L${layers - 1} 0 3000 500 7500 1000 6000 4000 3000 500)) (plane Wide (polygon L${Math.min(1, layers - 1)} 0 1000 1000 7000 1500 6500 7000 1500 6000 1000 1000) (window (polygon L0 0 3000 3000 5000 3000 5000 4500 3000 3000))) (boundary`,
    );

  it.each(STACKS.map((stack, index) => ({ name: stack.join('-'), stack, seed: 20261240 + index })))('have the cheapest paths to them: $name', ({ stack, seed }) => {
    const random = generator(seed);
    const seen = { found: 0, drops: 0, priced: 0 };
    for (let run = 0; run < 8; run++) {
      const context = contextOf(withPlanes(randomDsn(stack, random), stack.length), { ...RANDOM_OPTIONS, maxLatticeNodes: 2500 * stack.length });
      const { board, rules, lattice, access, occupancy } = context;
      board.planes.forEach(({ net, shape }, plane) => {
        if (context.profiles.viaOf(net) < 0) return;
        const radius = rules.viaDiameter(net) / 2;
        for (const column of columnsOf(context)) {
          const at = pointOf(lattice, column);
          if (access.inPlane(plane, column) !== contains(shape, at)) throw new Error(`plane ${plane} and column ${column}`);
          if (access.viaInPlane(plane, column, context.profiles.viaOf(net)) !== intersects(shape, circle(at, radius))) throw new Error(`plane ${plane} and a via at column ${column}`);
        }
      });
      const routed: RoutedNet[] = [];
      for (const name of ['A', 'B', 'Wide']) {
        const net = netNamed(board, name);
        const [first = -1, second, ...others] = board.nets[net]?.pads ?? [];
        if (second === undefined) continue;
        const planes = board.planes.flatMap((plane, index) => (plane.net === net ? [{ kind: 'plane', plane: index } as const] : []));
        const connections: RoutedConnection[] = [];
        for (const pad of [second, ...others].slice(0, 2)) {
          const request: SearchRequest = {
            net,
            sources: endpointsOf(context, pad),
            targets: [...endpointsOf(context, first), ...planes],
            window: everywhere(context),
            maxExpansions: Infinity,
          };
          for (const cost of [PRICED, HARD_BLOCK]) {
            const { connection } = findPath(context, request, cost);
            expect(connection === null ? Infinity : costOf(context, connection, cost)).toBe(cheapest(context, request, cost));
            if (connection === null) continue;
            seen.found += 1;
            if (connection.planeDrop) seen.drops += 1;
            if (cost === PRICED && costOf(context, connection, HARD_BLOCK) === Infinity) seen.priced += 1;
            if (cost === HARD_BLOCK) connections.push(connection);
          }
        }
        occupancy.stamp({ net, connections });
        routed.push({ net, connections });
      }
      expect(verifyBoard(board, toWiring(context, routed), RANDOM_OPTIONS).routerIntroduced).toEqual([]);
    }
    expect(seen.found).toBeGreaterThan(5);
    expect(seen.priced).toBeGreaterThan(0);
    if (stack.length > 1) expect(seen.drops).toBeGreaterThan(0);
  }, 120_000);
});

interface Made {
  readonly search: TreeSearch;
  readonly connection: RoutedConnection | null;
  readonly expansions: number;
}

/** Grows the tree of a net. Returns every search with its result, and what is missing. */
function grow(context: RouterContext, name: string): Remainder & { made: Made[] } {
  const connectivity = netConnectivity(context.board, EMPTY_WIRING)[netNamed(context.board, name)];
  if (connectivity === undefined) throw new Error(`there is no net ${name}`);
  const growth = growTree(context, fixedEndpoints(context), connectivity);
  const made: Made[] = [];
  let next = growth.next();
  while (!next.done) {
    const result = findPath(context, { ...next.value, maxExpansions: Infinity }, HARD_BLOCK);
    made.push({ search: next.value, ...result });
    next = growth.next(result.connection);
  }
  return { made, ...next.value };
}

const unroutedWith = (context: RouterContext, name: string, made: readonly Made[]): number | undefined => {
  const net = netNamed(context.board, name);
  const connections = made.flatMap(({ connection }) => connection ?? []);
  return netConnectivity(context.board, toWiring(context, [{ net, connections }]))[net]?.unrouted;
};

/** The pins of the pads that all of the endpoints are at. */
const pinsAt = (context: RouterContext, endpoints: readonly Endpoint[]): string[] => {
  const keys = new Set(endpoints.map((endpoint) => JSON.stringify(endpoint)));
  return context.board.pads.filter(({ id }) => endpointsOf(context, id).some((endpoint) => keys.has(JSON.stringify(endpoint)))).map(({ pin }) => pin);
};

describe('a tree of a net with planes', () => {
  it('starts at the pads outside the plane and leads to the plane, with few nodes expanded', () => {
    const context = contextOf(fixture('three-layers'));
    const { made, missing } = grow(context, 'GND');
    expect([missing, unroutedWith(context, 'GND', made)]).toEqual([0, 0]);
    expect(made.map(({ search }) => pinsAt(context, search.sources))).toEqual([['g1'], ['g2']]);
    for (const { search, connection, expansions } of made) {
      expect(search.targets).toContainEqual({ kind: 'plane', plane: 0 });
      expect(connection?.planeDrop).toBe(true);
      // The whole board has more than 25,000 nodes.
      expect(expansions).toBeLessThan(1500);
    }
  });

  it('joins pads by a plane that no pad is in', () => {
    const context = contextOf(fixture('power-plane'));
    const { made, missing } = grow(context, 'GND');
    expect(made.map(({ connection }) => connection?.planeDrop)).toEqual([true, true, true]);
    expect([missing, unroutedWith(context, 'GND', made)]).toEqual([0, 0]);
  });

  it('goes to another pad if that is cheaper than a via', () => {
    const context = contextOf(fixture('power-plane').replace('g3 10000 -6000', 'g3 3300 -2000'));
    const { made, missing } = grow(context, 'GND');
    expect(made.map(({ connection }) => connection?.planeDrop)).toEqual([false, true, true]);
    expect([missing, unroutedWith(context, 'GND', made)]).toEqual([0, 0]);
  });

  it('is searched for from the other parts if there is no way out of a part with a plane', () => {
    const context = contextOf(fixture('two-planes'));
    const { made, missing } = grow(context, 'GND');
    const { search, connection } = made.at(-1) ?? {};
    expect([missing, unroutedWith(context, 'GND', made)]).toEqual([0, 0]);
    expect(made.slice(0, -1).map((failed) => failed.connection)).toEqual([null, null]);
    expect(pinsAt(context, search?.sources ?? [])).toEqual(['g2', 'g3']);
    expect(search?.targets).toContainEqual({ kind: 'plane', plane: 0 });
    expect(connection?.planeDrop).toBe(true);
  });

  it('joins every plane that a via is in', () => {
    // The planes of the front and the back, which no pad is in, overlap.
    const dsn = fixture('two-planes').replace('(pin Front g1 2000 -2000)', '(pin Front g1 11000 -4000)').replace('  (pin Back g2 10000 -2000)', '  (pin Front g2 11000 -6000)').replace('(pin Back g3 10000 -6000)', '(pin Front g3 11000 -2000)').replace('11500 -500  11500 -7500', '10000 -500  10000 -7500');
    const context = contextOf(dsn);
    const { made, missing } = grow(context, 'GND');
    expect([missing, unroutedWith(context, 'GND', made)]).toEqual([0, 0]);
  });

  it('tells what is missing', () => {
    // The plane is too small to reach, and the wire of A is in the way.
    const context = contextOf(fixture('edge-of-plane').replace('5500 -3500  6500 -3500  6500 -4500  5500 -4500  5500 -3500', '5950 -3950  6050 -3950  6050 -4050  5950 -4050  5950 -3950').replace('6000 -700  6000 -2500', '6000 -700  6000 -7300'));
    const { made, missing, cutOff } = grow(context, 'GND');
    expect([missing, unroutedWith(context, 'GND', made)]).toEqual([1, 1]);
    expect(cutOff.map((pad) => context.board.pads[pad]?.pin)).toEqual(['g1', 'g2']);
  });
});

it('counts the nets that are routed, however many connections the planes take', async () => {
  const { board } = contextOf(fixture('power-plane'));
  const session = createRouteSession(board, resolveRules(board), netConnectivity(board, EMPTY_WIRING), {
    seed: DEFAULT_SEED,
    maxPasses: 100,
    effortLimit: Infinity,
    timeLimitMs: null,
    maxLatticeNodes: Infinity,
  });
  const routed: (readonly number[])[] = [];
  const { stoppedBy, passes } = await session.run({ onProgress: ({ netsRouted, netsTotal }) => routed.push([netsRouted, netsTotal]) });
  expect([stoppedBy, passes, routed.at(-1)]).toEqual(['converged', 1, [2, 2]]);
  expect(session.drop([{ kind: 'via', index: session.wiring().vias.length - 1 }])).toBe(1);
  expect(verifyBoard(board, session.wiring()).unrouted).toBe(1);
});

describe('cleaning', () => {
  const { board } = contextOf(fixture('three-layers'));
  const net = netNamed(board, 'GND');
  const at = (x: number, y: number): Point => ({ x: x * 10, y: y * 10 });
  const via = (center: Point): Via => ({ net, at: center, via: 0, origin: 'router' });
  const wire = (layer: number, ...points: Point[]): Wire => ({ net, layer, width: 2000, points, origin: 'router' });
  const clean = (routed: Wiring, on: Board = board): Wiring => {
    const cleaned = cleanupWiring(on, routed);
    expect(cleanupWiring(on, cleaned)).toEqual(cleaned);
    return cleaned;
  };
  const drop: Wiring = { wires: [wire(0, at(2000, -2000), at(2000, -3000))], vias: [via(at(2000, -3000))] };

  it('keeps a via into a plane and the wire to it', () => {
    expect(clean(drop)).toEqual(drop);
    expect(verifyBoard(board, drop).routerIntroduced).toEqual([]);
    expect(verifyBoard(board, EMPTY_WIRING).unrouted - verifyBoard(board, drop).unrouted).toBe(1);
    expect(clean(drop, { ...board, planes: [] })).toEqual(EMPTY_WIRING);
  });

  it('keeps a via that only touches the plane, whose centre is outside', () => {
    const { wires, vias } = drop;
    const planeFrom = (y: number): Board => ({
      ...board,
      planes: board.planes.map((plane) => ({ ...plane, shape: { radius: 0, skeleton: { kind: 'region', inverted: false, rings: [{ points: [at(0, y), at(12000, y), at(12000, -8000), at(0, -8000)] }] } } })),
    });
    expect(clean({ wires, vias }, planeFrom(-3300))).toEqual(drop);
    expect(verifyBoard(planeFrom(-3300), drop).routerIntroduced).toEqual([]);
    expect(clean({ wires, vias }, planeFrom(-3300.1))).toEqual(EMPTY_WIRING);
    // Without the plane, the end of the wire still holds the via for the verifier, but it connects nothing.
    expect(verifyBoard(planeFrom(-3300.1), drop).unrouted).toBe(verifyBoard(planeFrom(-3300.1), EMPTY_WIRING).unrouted);
  });

  it('keeps a via that touches a plane on the layer of its wire, but not one that has nothing else to join', () => {
    // Planes on the front, each from one x to another. The via at 2000 just touches one that starts at 2300.
    const planeFrom = (...xs: readonly (readonly [number, number])[]): Board => ({
      ...board,
      planes: xs.map(([left, right]) => ({
        net,
        layer: 0,
        shape: { radius: 0, skeleton: { kind: 'region', inverted: false, rings: [{ points: [at(left, -2500), at(right, -2500), at(right, -8000), at(left, -8000)] }] } },
      })),
    });
    const beside = planeFrom([2300, 5000]);
    expect(clean(drop, beside)).toEqual(drop);
    expect(verifyBoard(beside, drop).routerIntroduced).toEqual([]);
    const alone = { wires: [], vias: drop.vias };
    expect(clean(alone, beside)).toEqual(EMPTY_WIRING);
    // In the plane, the wire needs no via. It does to get from there to another plane.
    expect(clean(drop, planeFrom([1500, 5000]))).toEqual({ ...drop, vias: [] });
    expect(clean(drop, planeFrom([1500, 2200], [2300, 5000]))).toEqual(drop);
  });

  it('keeps a wire that ends in a plane on its layer, and a via between two planes', () => {
    const inner: Wiring = { wires: [...drop.wires, wire(2, at(2000, -3000), at(4000, -3000))], vias: drop.vias };
    const onBack: Board = { ...board, planes: board.planes.map((plane) => ({ ...plane, layer: 2 })) };
    expect(clean(inner, onBack)).toEqual(inner);
    const alone: Wiring = { wires: [], vias: [via(at(5000, -2000))] };
    expect(clean(alone, { ...board, planes: [...board.planes, ...onBack.planes] })).toEqual(alone);
    expect(clean(alone)).toEqual(EMPTY_WIRING);
  });
});
