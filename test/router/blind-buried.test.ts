import { describe, expect, it } from 'vitest';
import { autoroute } from '../../src/autoroute.js';
import type { Point } from '../../src/geom/point.js';
import { type Board, EMPTY_WIRING, type NetId, type Via, type Wire, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { type AdvancedRuleOptions, resolveRules } from '../../src/model/rules.js';
import { buildAccess } from '../../src/router/access.js';
import { cleanupWiring } from '../../src/router/cleanup.js';
import { type RouterContext, createSearchScratch } from '../../src/router/context.js';
import { buildLattice, columnOf } from '../../src/router/lattice.js';
import { DEFAULT_SEED } from '../../src/router/net-order.js';
import { createOccupancy } from '../../src/router/occupancy.js';
import { buildProfiles } from '../../src/router/profiles.js';
import { type PathStep, type RoutedConnection, type RoutedNet, copperOf, viasOf } from '../../src/router/routed.js';
import { createRouteSession } from '../../src/router/route.js';
import { HARD_BLOCK, findPath } from '../../src/router/search.js';
import { buildStaticMaps, viaLegal, wireLegal } from '../../src/router/static-maps.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { endpointsOf, netNamed, padNamed } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const fixture = (name: string): string => readFixture(`router/blind-buried/${name}.dsn`);

/**
 * `stacked.dsn` with one net N instead of A and B, whose class may use both blind vias: from p on F and q on In2 to a
 * through-hole pad t. Its two connections take a blind via each at the same point.
 */
const ONE_NET = fixture('stacked')
  .replace('(pin First t1 27000 -5000)', '(pin Through t 27000 -5000)')
  .replace('(pin Back t2 27000 -5000)', '')
  .replace('(net A (pins J1-p J1-t1))', '(net N (pins J1-p J1-q J1-t))')
  .replace('(net B (pins J1-q J1-t2))', '')
  .replace('(class Top A (circuit (use_via BlindTop))', '(class Both N (circuit (use_via BlindTop BlindBottom))')
  .replace(/\(class Bottom B .*\n/, '\n');

function contextOf(dsn: string, advanced: AdvancedRuleOptions = {}): RouterContext {
  const { board } = loadBoard(dsn);
  const rules = resolveRules(board, {}, advanced);
  const profiles = buildProfiles(board, rules);
  const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes: Infinity });
  const maps = buildStaticMaps(board, rules, profiles, lattice);
  const access = buildAccess(board, rules, profiles, maps);
  return { board, rules, profiles, lattice, maps, access, occupancy: createOccupancy(board, rules, profiles, maps, access), scratch: createSearchScratch(lattice) };
}

/** The column of the node nearest to a point in µm. */
const columnAt = ({ lattice }: RouterContext, x: number, y: number): number => columnOf(lattice, Math.round((10 * x) / lattice.pitch), Math.round((10 * y) / lattice.pitch));

const padstackNamed = ({ vias }: Board, name: string): number => vias.findIndex((via) => via.name === name);

/** The id of the profile of the padstack in the class of the net. */
const profileOf = ({ board, profiles }: RouterContext, net: NetId, padstack: string): number =>
  profiles.viasOf(net).find((id) => profiles.via[id]?.via === padstackNamed(board, padstack)) ?? -1;

const routedNet = (net: NetId, ...connections: Omit<RoutedConnection, 'net' | 'startEntry' | 'endEntry' | 'planeDrop'>[]): RoutedNet => ({
  net,
  connections: connections.map((connection) => ({ net, startEntry: null, endEntry: null, planeDrop: false, ...connection })),
});

const limits = { seed: DEFAULT_SEED, maxPasses: 100, effortLimit: Infinity, timeLimitMs: null, maxLatticeNodes: Infinity };
/** Enough to route the board, and to give up soon on a connection that cannot be made. */
const EFFORT = 1_000_000;

async function routed(dsn: string, advanced: AdvancedRuleOptions = {}, effortLimit = Infinity) {
  const { board } = loadBoard(dsn);
  const session = createRouteSession(board, resolveRules(board, {}, advanced), netConnectivity(board, EMPTY_WIRING), { ...limits, effortLimit });
  await session.run({});
  return { board, session };
}

/** The points where more than one via stands. */
const stackedAt = ({ vias }: Wiring): string[] => {
  const keys = vias.map(({ at }) => `${at.x} ${at.y}`);
  return [...new Set(keys.filter((key, index) => keys.indexOf(key) !== index))];
};

describe('profiles of blind and buried vias', () => {
  it('lists every via of a class, with the layers that it spans', () => {
    const context = contextOf(fixture('multi-hop'));
    const { board, profiles } = context;
    const net = netNamed(board, 'A');
    expect(profiles.viasOf(net).map((id) => profiles.via[id])).toMatchObject([
      { via: padstackNamed(board, 'BlindTop'), layers: [0, 1], fromLayer: 0, toLayer: 1 },
      { via: padstackNamed(board, 'Buried'), layers: [1, 2], fromLayer: 1, toLayer: 2 },
      { via: padstackNamed(board, 'BlindBottom'), layers: [2, 3], fromLayer: 2, toLayer: 3 },
    ]);
    expect(profiles.viaOf(net)).toBe(profiles.viasOf(net)[0]);
  });
});

describe('static maps', () => {
  it('lets a via stand under a pad on a layer that it does not span', () => {
    const context = contextOf(fixture('multi-hop'));
    const net = netNamed(context.board, 'A');
    const underP = columnAt(context, 3000, -5000);
    expect(['BlindTop', 'Buried', 'BlindBottom'].map((name) => viaLegal(context.maps, net, profileOf(context, net, name), underP))).toEqual([false, true, true]);
  });

  it('keeps wires and vias away from an input via on its layers only', () => {
    // An input BlindTop via of net A, where net B may still pass on In2 and B, and stack its own blind via.
    const dsn = fixture('stacked').replace('(wiring)', '(wiring (via BlindTop 4000 -1500 (net A)))');
    const context = contextOf(dsn);
    const b = netNamed(context.board, 'B');
    const column = columnAt(context, 4000, -1500);
    const wire = context.profiles.wireOf(b);
    expect(context.lattice.layers.map((_, slot) => wireLegal(context.maps, b, wire, slot, column))).toEqual([false, false, true, true]);
    expect(viaLegal(context.maps, b, profileOf(context, b, 'BlindBottom'), column)).toBe(true);
    const unstacked = contextOf(dsn, { allowStackedVias: false });
    expect(viaLegal(unstacked.maps, b, profileOf(unstacked, b, 'BlindBottom'), column)).toBe(false);
  });
});

describe('occupancy', () => {
  /** Net A of `stacked.dsn` with a BlindTop via at the column, from F to In1. */
  const blindAt = (context: RouterContext, column: number): RoutedNet =>
    routedNet(netNamed(context.board, 'A'), {
      steps: [
        { layerSlot: 0, column },
        { layerSlot: 1, column },
      ],
    });

  it('counts a blind via on the layers that it spans, and among the vias that share one of them', () => {
    const context = contextOf(fixture('stacked'));
    const [a, b] = [netNamed(context.board, 'A'), netNamed(context.board, 'B')];
    const column = columnAt(context, 8000, -2000);
    context.occupancy.stamp(blindAt(context, column));
    const wire = context.profiles.wireOf(b);
    expect(context.lattice.layers.map((_, slot) => context.occupancy.wire(wire, slot, column))).toEqual([1, 1, 0, 0]);
    expect(context.occupancy.via(profileOf(context, b, 'BlindBottom'), column)).toBe(0);
    expect(context.occupancy.via(profileOf(context, a, 'BlindTop'), column)).toBe(1);
  });

  it('counts a blind via among all vias if vias may not stack', () => {
    const context = contextOf(fixture('stacked'), { allowStackedVias: false });
    const column = columnAt(context, 8000, -2000);
    context.occupancy.stamp(blindAt(context, column));
    expect(context.occupancy.via(profileOf(context, netNamed(context.board, 'B'), 'BlindBottom'), column)).toBe(1);
  });

  it('counts a wire among the vias that span its layer only', () => {
    const context = contextOf(fixture('stacked'));
    const [a, b] = [netNamed(context.board, 'A'), netNamed(context.board, 'B')];
    const [from, to] = [columnAt(context, 7000, -2000), columnAt(context, 9000, -2000)];
    const steps: PathStep[] = [];
    for (let column = from; column <= to; column++) steps.push({ layerSlot: 2, column });
    context.occupancy.stamp(routedNet(b, { steps }));
    const middle = columnAt(context, 8000, -2000);
    expect([context.occupancy.via(profileOf(context, a, 'BlindTop'), middle), context.occupancy.wire(context.profiles.wireOf(a), 2, middle)]).toEqual([0, 1]);
  });
});

describe('search', () => {
  it('changes layers by as many blind and buried vias as it takes', () => {
    for (const name of ['multi-hop', 'multi-hop-6']) {
      const context = contextOf(fixture(name));
      const { board, lattice, profiles } = context;
      const net = netNamed(board, 'A');
      const window = { ix0: lattice.ix0, iy0: lattice.iy0, ix1: lattice.ix0 + lattice.nx - 1, iy1: lattice.iy0 + lattice.ny - 1 };
      const request = { net, sources: endpointsOf(context, padNamed(board, 'p').id), targets: endpointsOf(context, padNamed(board, 'q').id), window, maxExpansions: Infinity };
      const { connection } = findPath(context, request, HARD_BLOCK);
      if (connection === null) throw new Error(`${name} must have a path`);
      const layers = connection.steps.map(({ layerSlot }) => lattice.layers[layerSlot]).filter((layer, index, all) => layer !== all[index - 1]);
      expect(layers).toEqual([0, 1, lattice.layers.length - 2, lattice.layers.length - 1]);
      expect(viasOf(profiles, connection).map(({ viaProfile }) => board.vias[profiles.via[viaProfile]?.via ?? -1]?.name)).toEqual(['BlindTop', 'Buried', 'BlindBottom']);
      expect(context.scratch.cameVia).toBeDefined();
    }
  });

  it('gives up at once on a target that no via of the net leads to', () => {
    // From p on F, the vias of N lead to In1 only, and q is on In2.
    const context = contextOf(ONE_NET);
    const { board, lattice } = context;
    const window = { ix0: lattice.ix0, iy0: lattice.iy0, ix1: lattice.ix0 + lattice.nx - 1, iy1: lattice.iy0 + lattice.ny - 1 };
    const request = { net: netNamed(board, 'N'), sources: endpointsOf(context, padNamed(board, 'p').id), targets: endpointsOf(context, padNamed(board, 'q').id), window, maxExpansions: Infinity };
    expect(findPath(context, request, HARD_BLOCK)).toEqual({ connection: null, expansions: 0 });
  });

  it('needs no memory for the choice of vias where every class has one', () => {
    const context = contextOf(readFixture('router/plane-routing/four-layers.dsn'));
    const { board, lattice } = context;
    const [first] = board.nets.filter(({ pads }) => pads.length >= 2);
    if (first === undefined) throw new Error('the board must have a net');
    const [from, to] = first.pads;
    const window = { ix0: lattice.ix0, iy0: lattice.iy0, ix1: lattice.ix0 + lattice.nx - 1, iy1: lattice.iy0 + lattice.ny - 1 };
    const request = { net: first.id, sources: endpointsOf(context, from ?? -1), targets: endpointsOf(context, to ?? -1), window, maxExpansions: Infinity };
    expect(findPath(context, request, HARD_BLOCK).connection).not.toBeNull();
    expect(context.scratch.cameVia).toBeUndefined();
  });
});

describe('copper', () => {
  it('keeps vias of different padstacks at one column, and one via of each padstack', () => {
    const context = contextOf(ONE_NET);
    const { board } = context;
    const net = netNamed(board, 'N');
    const [top, bottom] = [profileOf(context, net, 'BlindTop'), profileOf(context, net, 'BlindBottom')];
    const column = columnAt(context, 8000, -2000);
    const node = (layerSlot: number): PathStep => ({ layerSlot, column });
    const { vias } = copperOf(context, routedNet(net, { steps: [node(0), node(1)], viaProfiles: [top] }, { steps: [node(2), node(3)], viaProfiles: [bottom] }, { steps: [node(1), node(0)], viaProfiles: [top] }));
    expect(vias.map(({ via }) => board.vias[via]?.name)).toEqual(['BlindTop', 'BlindBottom']);
    expect(new Set(vias.map(({ at }) => `${at.x} ${at.y}`)).size).toBe(1);
  });
});

describe('cleanup', () => {
  const { board } = loadBoard(ONE_NET);
  const net = netNamed(board, 'N');
  const [top, bottom] = [padstackNamed(board, 'BlindTop'), padstackNamed(board, 'BlindBottom')];
  const at = (x: number, y: number): Point => ({ x: x * 10, y: y * 10 });
  const via = (padstack: number, center: Point): Via => ({ net, at: center, via: padstack, origin: 'router' });
  const wire = (layer: number, ...points: Point[]): Wire => ({ net, layer, width: 2000, points, origin: 'router' });
  // From the pads p and q to the column of the vias, then on to t.
  const [p, middle, t] = [at(3000, -5000), at(10000, -5000), at(27000, -5000)];

  it('keeps each of two vias at one point that joins copper on its own layers', () => {
    const routedWiring: Wiring = { wires: [wire(0, p, middle), wire(1, middle, t), wire(2, p, middle), wire(3, middle, t)], vias: [via(top, middle), via(bottom, middle)] };
    expect(cleanupWiring(board, routedWiring)).toEqual(routedWiring);
  });

  it('removes a via that only meets copper on a layer that it does not span', () => {
    const passing = wire(2, at(10000, -1000), at(10000, -9000));
    const cleaned = cleanupWiring(board, { wires: [wire(0, p, middle), passing], vias: [via(top, middle)] });
    expect(cleaned.vias).toEqual([]);
  });

  it('joins a straight wire across the point of a via that does not span its layer', () => {
    const halves = [wire(2, p, middle), wire(2, middle, t)];
    const cleaned = cleanupWiring(board, { wires: [wire(0, p, middle), wire(1, middle, t), ...halves], vias: [via(top, middle)] });
    expect(cleaned.wires.filter(({ layer }) => layer === 2).map(({ points }) => points)).toEqual([[p, t]]);
    expect(cleaned.vias).toHaveLength(1);
  });
});

describe('routing', { timeout: 60_000 }, () => {
  it('drops one of two stacked vias of a net without ripping the connection of the other', async () => {
    const { board, session } = await routed(ONE_NET);
    const wiring = session.wiring();
    expect([verifyBoard(board, wiring).unrouted, stackedAt(wiring)]).toEqual([0, [expect.any(String)]]);
    const blindTop = wiring.vias.findIndex(({ via }) => board.vias[via]?.name === 'BlindTop');
    expect(session.drop([{ kind: 'via', index: blindTop }])).toBe(1);
    const after = session.wiring();
    expect(after.vias.map(({ via, at }) => [board.vias[via]?.name, at])).toEqual([['BlindBottom', wiring.vias[blindTop]?.at]]);
    expect(verifyBoard(board, after).unrouted).toBe(1);
  });

  it('stacks the blind vias of two nets at one point, unless vias may not stack', async () => {
    const stacked = await routed(fixture('stacked'));
    expect([verifyBoard(stacked.board, stacked.session.wiring()).unrouted, stackedAt(stacked.session.wiring())]).toEqual([0, [expect.any(String)]]);
    // Only that point is left for a via between the layers of each net, so one of them cannot be routed.
    const apart = await routed(fixture('stacked'), { allowStackedVias: false }, EFFORT);
    expect([verifyBoard(apart.board, apart.session.wiring()).unrouted, stackedAt(apart.session.wiring())]).toEqual([1, []]);
  });
});

describe('boards with only through vias', { timeout: 60_000 }, () => {
  // The SES of each was written before the router knew blind and buried vias. A through via joins every pair of layers,
  // so the searches change layers in the same order as then, and the result is the same to the byte.
  it.each(['multilayer-gt4/six-layers', 'multilayer-gt4/eight-layers', 'plane-routing/four-layers', 'plane-routing/power-plane'])('routes %s as before', async (name) => {
    const { ses } = await autoroute(readFixture(`router/${name}.dsn`));
    expect(ses).toBe(readFixture(`router/blind-buried/through/${name.replace('/', '-')}.ses`));
  });
});
