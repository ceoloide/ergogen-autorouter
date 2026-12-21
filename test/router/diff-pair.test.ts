import { describe, expect, it } from 'vitest';
import { gap } from '../../src/geom/distance.js';
import { type Point, sqDist } from '../../src/geom/point.js';
import { capsule } from '../../src/geom/shapes.js';
import { type Board, EMPTY_WIRING, type NetId, type Wire, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { type RuleOptions, resolveRules } from '../../src/model/rules.js';
import { buildAccess } from '../../src/router/access.js';
import { cleanupWiring } from '../../src/router/cleanup.js';
import { type RouterContext, createSearchScratch } from '../../src/router/context.js';
import { coupledTask, createCoupledRouter } from '../../src/router/diff-pair.js';
import { buildLattice, columnOf } from '../../src/router/lattice.js';
import { conflictsOf, negotiatedCost, pressureOf, recordConflict } from '../../src/router/negotiate.js';
import { DEFAULT_SEED, netOrder } from '../../src/router/net-order.js';
import { createOccupancy } from '../../src/router/occupancy.js';
import { type Profiles, buildProfiles } from '../../src/router/profiles.js';
import { type RouteLimits, type RouteSession, createRouteSession } from '../../src/router/route.js';
import type { RoutedConnection, RoutedNet } from '../../src/router/routed.js';
import { buildStaticMaps } from '../../src/router/static-maps.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { netNamed } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

/**
 * Boards with every length in µm:
 * - `usb-2l`: 30 × 20 mm, two layers, classes of 200 wide with a clearance of 150. A connector on F at x = 3000 with
 *   VBUS, D-, D+ and GND 650 apart, and the same pins 650 apart at x = 26000, 3000 lower. A keepout on both layers from
 *   (12000, -5000) to (16000, -14000) is in the way of the straight line.
 * - `vias-4l`: 30 × 16 mm, four layers, classes of 200 / 200. A keepout on F across the whole board at x 13000 to 17000.
 *   A+ and A- go from pads on F at x = 2000 to pads on In1 at x = 28000, with a blind via from F to In1 only. B+ and B-
 *   go from pads on F to pads on F, 8000 lower, with a through via.
 * - `congestion`: 30 × 20 mm, two layers, classes of 200 / 200. Every net crosses a slot at x 13000 to 17000 that is
 *   3400 high and open on F only: S1, the pairs P1 / N1 and P2 / N2, and S2, from top to bottom, all straight across from
 *   x = 3000 to x = 27000. The pairs are in the middle of the slot, which leaves too little room above and below them
 *   for the single wires until they move closer together.
 * - `interleaved`: 30 × 15 mm, two layers, classes of 200 / 200. The pads of P1, P2, N1 and N2 are on F, in that order
 *   from top to bottom, 1500 apart at x = 3000 and the same at x = 27000: each pair has a net of the other between its
 *   pads, so the escapes of the two pairs cross unless one of them leaves its pads another way.
 * - `partner-wire`: 30 × 10 mm, one layer, classes of 200 / 150. P goes straight across from x = 3000 to x = 27000 at
 *   y = -3000. N is wired as input, below it, and runs 600 from the straight line of P between x = 8000 and 22000.
 * - `refine`: the pocket of `blockedPocketBoard(850)` in tier S, whose net P is only routed on a lattice finer than one
 *   for the whole board can be, and the pair DP / DN straight across the top of the board, 1000 apart.
 * - `lift`: the same pocket, whose net R cuts P off until it is lifted, and the short pair DP / DN just above the
 *   straight line of P outside the pocket, from x = 140700 to 143300: DP at 700 from it, DN 1000 higher.
 * - `half-inside`: as `lift`, with a keepout from the bottom of the board up to y = 45800 between P2 and the pocket,
 *   which P goes over. The pair runs across above it, from x = 139000 to 145000, DP at 900 and DN at 1900 from its top,
 *   astride the top of the region of P: the copper of DP is inside it, that of DN is not.
 */
const fixture = (name: string): Board => {
  const { board, diagnostics } = loadBoard(readFixture(`router/diff-pair/${name}.dsn`));
  if (diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));
  return board;
};

const RULES: Readonly<Record<'usb-2l' | 'vias-4l' | 'congestion', RuleOptions>> = {
  'usb-2l': { diffPairs: [{ name: 'USB', positive: 'D+', negative: 'D-', gapUm: 180, widthUm: 250, maxUncoupledLengthUm: 5000 }] },
  'vias-4l': {
    diffPairs: [
      { positive: 'A+', negative: 'A-', gapUm: 200, maxUncoupledLengthUm: 5000 },
      { positive: 'B+', negative: 'B-', gapUm: 250, widthUm: 200, maxUncoupledLengthUm: 5000 },
    ],
  },
  congestion: {
    diffPairs: [
      { positive: 'P1', negative: 'N1', gapUm: 200, maxUncoupledLengthUm: 5000 },
      { positive: 'P2', negative: 'N2', gapUm: 200, maxUncoupledLengthUm: 5000 },
    ],
  },
};

const limits: RouteLimits = { seed: DEFAULT_SEED, maxPasses: 100, effortLimit: Infinity, timeLimitMs: null, maxLatticeNodes: Infinity };

async function routed(board: Board, advanced: RuleOptions, routeLimits = limits): Promise<{ session: RouteSession; wiring: Wiring; conflicts: number }> {
  const session = createRouteSession(board, resolveRules(board, advanced), netConnectivity(board, EMPTY_WIRING), routeLimits);
  let conflicts = 0;
  await session.run({ onProgress: (progress) => (conflicts = Math.max(conflicts, progress.conflicts)) });
  return { session, wiring: session.wiring(), conflicts };
}

const wiresOf = (wiring: Wiring, net: NetId): Wire[] => wiring.wires.filter((wire) => wire.net === net);

/** The maps and the occupancy of the board on the lattice that a session routes on first, with these pads necked long. */
function contextOf(board: Board, advanced: RuleOptions, longNecks: ReadonlySet<number> = new Set()): RouterContext {
  const rules = resolveRules(board, advanced);
  const profiles = buildProfiles(board, rules);
  const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes: Infinity });
  const maps = buildStaticMaps(board, rules, profiles, lattice);
  const access = buildAccess(board, rules, profiles, maps, longNecks);
  return { board, rules, profiles, lattice, maps, access, occupancy: createOccupancy(board, rules, profiles, maps, access), scratch: createSearchScratch(lattice) };
}

/** Routes a pair as one at the price of the first pass, on the maps and the occupancy of the context. */
function coupledLegs(context: RouterContext, pairIndex: number): readonly [RoutedConnection, RoutedConnection] {
  const pair = context.profiles.pairs[pairIndex];
  const connectivity = netConnectivity(context.board, EMPTY_WIRING);
  const of = (net: NetId) => connectivity.find((entry) => entry.net === net);
  const task = pair === undefined ? null : coupledTask(pair, context.board, of(pair.positive), of(pair.negative));
  if (task === null) throw new Error(`pair ${pairIndex} is not routed as one`);
  const search = createCoupledRouter(context).route(task, negotiatedCost(pressureOf(1)), Infinity, 0);
  let next = search.next();
  while (next.done !== true) next = search.next();
  if (next.value.legs === null) throw new Error(`pair ${pairIndex} has no route`);
  return next.value.legs;
}

/** Counts the connection as the routed net. */
function stamp({ occupancy }: RouterContext, connection: RoutedConnection): RoutedNet {
  const net: RoutedNet = { net: connection.net, connections: [connection] };
  occupancy.stamp(net);
  return net;
}

const pointOf = (ix: number, iy: number, pitch: number): Point => ({ x: ix * pitch, y: iy * pitch });

/** A connection along nodes of a layer slot, given as node indices. */
const along = ({ lattice }: RouterContext, net: NetId, layerSlot: number, nodes: readonly (readonly [number, number])[]): RoutedConnection => ({
  net,
  steps: nodes.map(([ix, iy]) => ({ layerSlot, column: columnOf(lattice, ix, iy) })),
  startEntry: null,
  endEntry: null,
  planeDrop: false,
});

/** The smallest copper gap between the wires of two nets on a shared layer. */
function closest(wiring: Wiring, a: NetId, b: NetId): number {
  const segments = (net: NetId) =>
    wiresOf(wiring, net).flatMap(({ layer, width, points }) => points.slice(1).map((to, index) => ({ layer, shape: capsule(points[index] ?? to, to, width / 2) })));
  let least = Infinity;
  for (const p of segments(a)) for (const n of segments(b)) if (p.layer === n.layer) least = Math.min(least, gap(p.shape, n.shape));
  return least;
}

const length = (wires: readonly Wire[]): number =>
  wires.reduce((sum, { points }) => sum + points.slice(1).reduce((run, to, index) => run + Math.sqrt(sqDist(points[index] ?? to, to)), 0), 0);

describe('profiles of differential pairs', () => {
  it('add a coupled probe for the wires and one for each shared via, which cover both nets of the pair', () => {
    const board = fixture('usb-2l');
    const rules = resolveRules(board, RULES['usb-2l']);
    const profiles = buildProfiles(board, rules);
    const [dp, dn, vbus] = [netNamed(board, 'D+'), netNamed(board, 'D-'), netNamed(board, 'VBUS')];
    expect(profiles.pairs).toHaveLength(1);
    const [pair] = profiles.pairs;
    expect(pair).toMatchObject({ id: 0, rule: 0, positive: dp, negative: dn, width: 2500, gap: 1800 });
    if (pair === undefined) return;
    // The wires are the gap apart, along an axis and at 45°, and closer than the gap and the guard band, so that the
    // verifier counts them as coupled.
    const [axis, diagonal] = [pair.axisOffsets[0] + pair.axisOffsets[1], (pair.diagonalOffsets[0] + pair.diagonalOffsets[1]) * Math.SQRT2];
    for (const apart of [axis, diagonal]) {
      expect(apart - pair.width).toBeGreaterThanOrEqual(pair.gap);
      expect(apart - pair.width).toBeLessThanOrEqual(pair.gap + 2);
    }
    expect(Math.abs(pair.axisOffsets[0] - pair.axisOffsets[1])).toBeLessThanOrEqual(1);
    expect(profiles.wire[pair.wire]).toEqual({ id: pair.wire, width: 2 * pair.spread + 2500, clearance: 1500, legs: [dp, dn] });
    expect(pair.spread).toBeGreaterThan(pair.offset);
    expect(pair.vias).toHaveLength(1);
    const viaProbe = profiles.via[pair.vias[0] ?? -1];
    expect(viaProbe).toMatchObject({ via: 0, layers: [0, 1], legs: [dp, dn] });
    // The vias are the via diameter and the clearance apart, which is more than the wires.
    expect(pair.viaOffsets).toEqual([Math.ceil((6000 + 1500) / 2) + 1]);
    expect(viaProbe?.diameter).toBeGreaterThanOrEqual(2 * (pair.viaOffsets[0] ?? 0) + 6000);
    // The coupled probes come after those of the nets, which no net has as its own, and do not change `finest`.
    expect(pair.wire).toBe(profiles.wire.length - 1);
    expect(board.nets.map(({ id }) => profiles.wireOf(id))).not.toContain(pair.wire);
    expect(profiles.finest).toBe(2000 + 1500);
    expect([dp, dn, vbus].map(profiles.pairOf)).toEqual([0, 0, -1]);
  });

  it('give the nets of a pair profiles of their own only if its gap is larger than their clearance', () => {
    const usb = fixture('usb-2l');
    const usbProfiles = buildProfiles(usb, resolveRules(usb, RULES['usb-2l']));
    const [dp, dn, vbus, gnd] = ['D+', 'D-', 'VBUS', 'GND'].map((name) => usbProfiles.wireOf(netNamed(usb, name)));
    expect(new Set([dp, dn, vbus])).toHaveProperty('size', 3);
    expect(gnd).toBe(vbus);
    const congested = fixture('congestion');
    const profiles = buildProfiles(congested, resolveRules(congested, RULES.congestion));
    expect(new Set(['S1', 'P1', 'N1', 'P2', 'N2', 'S2'].map((name) => profiles.wireOf(netNamed(congested, name))))).toEqual(new Set([0]));
    // Alike pairs share their coupled probes.
    expect(profiles.pairs.map(({ wire }) => wire)).toEqual([1, 1]);
    expect(profiles.pairs.map(({ vias }) => vias)).toEqual([[1], [1]]);
  });

  it('are nothing with an empty list of pairs, down to every node of every map', () => {
    for (const name of ['usb-2l', 'vias-4l', 'congestion'] as const) {
      const board = fixture(name);
      const [without, empty] = [resolveRules(board), resolveRules(board, { diffPairs: [] })];
      const [profiles, emptyProfiles] = [buildProfiles(board, without), buildProfiles(board, empty)];
      const ofNets = ({ wire, via, finest, pairs, wireOf, viasOf }: Profiles) => ({ wire, via, finest, pairs, nets: board.nets.map(({ id }) => [wireOf(id), viasOf(id)]) });
      expect(ofNets(emptyProfiles)).toEqual(ofNets(profiles));
      expect(emptyProfiles.pairs).toEqual([]);
      const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes: Infinity });
      const [maps, emptyMaps] = [buildStaticMaps(board, without, profiles, lattice), buildStaticMaps(board, empty, emptyProfiles, lattice)];
      const columns = Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column);
      for (const { id } of profiles.wire) {
        for (const slot of lattice.layers.keys()) {
          expect(columns.map((column) => emptyMaps.wireOwner(id, slot, column))).toEqual(columns.map((column) => maps.wireOwner(id, slot, column)));
        }
      }
      for (const { id } of profiles.via) {
        expect(columns.map((column) => emptyMaps.viaOwner(id, column))).toEqual(columns.map((column) => maps.viaOwner(id, column)));
      }
      const [access, emptyAccess] = [buildAccess(board, without, profiles, maps), buildAccess(board, empty, emptyProfiles, emptyMaps)];
      expect(emptyAccess.entries).toEqual(access.entries);
    }
  });
});

describe('the order of the nets with differential pairs', () => {
  it('puts each pair first, positive then negative, in the order of its first net, and leaves the rest as it was', () => {
    const board = fixture('congestion');
    const ids = board.nets.map(({ id }) => id);
    const [s1, p1, n1, p2, n2, s2] = ['S1', 'P1', 'N1', 'P2', 'N2', 'S2'].map((name) => netNamed(board, name));
    if (s1 === undefined || p1 === undefined || n1 === undefined || p2 === undefined || n2 === undefined || s2 === undefined) throw new Error('no nets');
    const plain = netOrder(board, ids, DEFAULT_SEED);
    expect(netOrder(board, ids, DEFAULT_SEED, [])).toEqual(plain);
    const order = netOrder(board, ids, DEFAULT_SEED, [[p2, n2], [n1, p1]]);
    expect(order.slice(0, 4)).toEqual(plain.indexOf(p2) < Math.min(plain.indexOf(n1), plain.indexOf(p1)) ? [p2, n2, n1, p1] : [n1, p1, p2, n2]);
    expect(order.slice(4)).toEqual(plain.filter((net) => net === s1 || net === s2));
    // A pair with one net to route is that net alone.
    expect(netOrder(board, [s1, n1, s2], DEFAULT_SEED, [[p1, n1]])).toEqual([n1, ...netOrder(board, [s1, s2], DEFAULT_SEED)]);
  });
});

describe('routing differential pairs as one', () => {
  for (const name of ['usb-2l', 'vias-4l', 'congestion'] as const) {
    it(`connects every net of ${name} without a violation or an uncoupled stretch, the same way every time`, async () => {
      const board = fixture(name);
      const advanced = RULES[name];
      const { wiring } = await routed(board, advanced);
      const report = verifyBoard(board, wiring, advanced);
      expect(report.routerIntroduced).toEqual([]);
      expect(report.unrouted).toBe(0);
      expect(report.constraints).toEqual([]);
      for (const { positive, negative, gapUm, widthUm } of advanced.diffPairs ?? []) {
        const [p, n] = [netNamed(board, positive), netNamed(board, negative)] as const;
        expect(closest(wiring, p, n)).toBeGreaterThanOrEqual(gapUm * 10);
        if (widthUm !== undefined) expect(new Set([...wiresOf(wiring, p), ...wiresOf(wiring, n)].map(({ width }) => width))).toEqual(new Set([widthUm * 10]));
      }
      expect((await routed(board, advanced)).wiring).toEqual(wiring);
    }, 30_000);
  }

  it('routes the USB pair side by side around the keepout, which the nets one by one are not', async () => {
    const board = fixture('usb-2l');
    const [dp, dn] = [netNamed(board, 'D+'), netNamed(board, 'D-')] as const;
    const { wiring } = await routed(board, RULES['usb-2l']);
    // One wire for each net, of about the same length.
    expect([dp, dn].map((net) => wiresOf(wiring, net).length)).toEqual([1, 1]);
    const [lengthP, lengthN] = [dp, dn].map((net) => length(wiresOf(wiring, net)));
    expect(Math.abs((lengthP ?? 0) - (lengthN ?? 0))).toBeLessThan(10_000);
    // Without the pair, the two nets go around the keepout too far apart to be coupled.
    const apart = (await routed(board, {})).wiring;
    const report = verifyBoard(board, apart, RULES['usb-2l']);
    expect(report.unrouted).toBe(0);
    expect(report.constraints.map(({ kind }) => kind)).toEqual(['diff-pair-uncoupled']);
  }, 30_000);

  it('changes layers with the vias of each pair side by side: blind ones for A, through ones for B', async () => {
    const board = fixture('vias-4l');
    const { wiring } = await routed(board, RULES['vias-4l']);
    const padstack = (name: string): number => board.vias.findIndex((via) => via.name === name);
    const viasOf = (name: string) => wiring.vias.filter((via) => via.net === netNamed(board, name));
    expect(viasOf('A+').map(({ via }) => via)).toEqual([padstack('BlindTop')]);
    expect(viasOf('A-').map(({ via }) => via)).toEqual([padstack('BlindTop')]);
    expect(viasOf('B+').map(({ via }) => via)).toEqual([padstack('Through'), padstack('Through')]);
    expect(viasOf('B-').map(({ via }) => via)).toEqual([padstack('Through'), padstack('Through')]);
    // Each via of a positive net has its partner across the centre line, at the via diameter and the clearance at least.
    for (const [positive, negative] of [['A+', 'A-'], ['B+', 'B-']] as const) {
      viasOf(positive).forEach(({ at, via }, index) => {
        const partner: Point | undefined = viasOf(negative)[index]?.at;
        const apart = partner === undefined ? 0 : Math.sqrt(sqDist(at, partner));
        expect(apart).toBeGreaterThanOrEqual((board.vias[via]?.diameter ?? 0) + 2000);
        expect(apart).toBeLessThan((board.vias[via]?.diameter ?? 0) + 2000 + 100);
      });
    }
    // B goes under the keepout and comes back up; A ends on In1.
    expect(new Set(wiresOf(wiring, netNamed(board, 'B+')).map(({ layer }) => layer)).size).toBe(2);
    expect(wiresOf(wiring, netNamed(board, 'A+')).at(-1)?.layer).toBe(board.layers.findIndex(({ name }) => name === 'In1'));
  }, 30_000);

  it('negotiates the slot between the pairs and the single wires: the pairs are rerouted together closer to each other', async () => {
    const board = fixture('congestion');
    const { wiring, conflicts } = await routed(board, RULES.congestion);
    expect(conflicts).toBeGreaterThan(0);
    // In the middle of the slot, the pairs no longer have the room between them that their pads have.
    const across = (net: string): number[] =>
      wiresOf(wiring, netNamed(board, net)).flatMap(({ points }) =>
        points.slice(1).flatMap((b, index) => {
          const a = points[index] ?? b;
          if (Math.min(a.x, b.x) > 150_000 || Math.max(a.x, b.x) < 150_000 || a.x === b.x) return [];
          return [a.y + ((b.y - a.y) * (150_000 - a.x)) / (b.x - a.x)];
        }),
      );
    const [yN1, yP2] = [across('N1'), across('P2')];
    expect(yN1.length).toBeGreaterThan(0);
    expect(yP2.length).toBeGreaterThan(0);
    // Their pads are 10000 apart, and the slot is 34000 high for 4 single wires and 4 wires of pairs.
    expect(Math.min(...yN1) - Math.max(...yP2)).toBeLessThan(7_000);
  }, 30_000);

  it('is the same with an empty list of pairs as without one', async () => {
    const board = fixture('usb-2l');
    expect((await routed(board, { diffPairs: [] })).wiring).toEqual((await routed(board, {})).wiring);
  }, 30_000);
});

describe('a coupled pair is one', () => {
  it('when a wire or a via of either net is dropped, both nets are ripped', async () => {
    for (const [name, item] of [['usb-2l', 'D+'], ['vias-4l', 'B-']] as const) {
      const board = fixture(name);
      const { session, wiring } = await routed(board, RULES[name]);
      const net = netNamed(board, item);
      const dropped = name === 'usb-2l'
        ? { kind: 'wire' as const, index: wiring.wires.findIndex((wire) => wire.net === net) }
        : { kind: 'via' as const, index: wiring.vias.findIndex((via) => via.net === net) };
      expect(session.drop([dropped])).toBe(2);
      const after = session.wiring();
      for (const { positive, negative } of RULES[name].diffPairs ?? []) {
        const legs = [positive, negative].map((leg) => netNamed(board, leg));
        const isDropped = legs.includes(net);
        for (const leg of legs) expect([...wiresOf(after, leg), ...after.vias.filter((via) => via.net === leg)].length === 0).toBe(isDropped);
      }
      expect(verifyBoard(board, after, RULES[name]).unrouted).toBe(2);
    }
  }, 30_000);

  it('rips both nets together when conflicts are left at the last pass', async () => {
    const board = fixture('congestion');
    const advanced = RULES.congestion;
    const { wiring } = await routed(board, advanced, { ...limits, maxPasses: 1 });
    const report = verifyBoard(board, wiring, advanced);
    expect(report.routerIntroduced).toEqual([]);
    // Something was ripped, but never one net of a pair alone.
    expect(report.unrouted).toBeGreaterThan(0);
    for (const { positive, negative } of advanced.diffPairs ?? []) {
      const [p, n] = [positive, negative].map((leg) => wiresOf(wiring, netNamed(board, leg)).length > 0);
      expect(p).toBe(n);
    }
  }, 30_000);

  it('keeps its wires where they were in the cleanup, at the width of the pair', async () => {
    const board = fixture('usb-2l');
    const { session, wiring } = await routed(board, RULES['usb-2l']);
    for (const name of ['D+', 'D-']) {
      const net = netNamed(board, name);
      const raw = session.copper().filter((copper) => copper.net === net).flatMap((copper) => copper.wiring.wires);
      const cleaned = wiresOf(wiring, net);
      const rawPoints = new Set(raw.flatMap(({ points }) => points.map(({ x, y }) => `${x} ${y}`)));
      expect(cleaned.flatMap(({ points }) => points).every(({ x, y }) => rawPoints.has(`${x} ${y}`))).toBe(true);
      expect(length(cleaned)).toBeCloseTo(length(raw), 6);
      expect(cleaned.every(({ width }) => width === 2500)).toBe(true);
    }
  }, 30_000);
});

describe('cleanup with the width of a differential pair', () => {
  it('merges wires of the width of the pair through a pad, which it would keep apart as necks of the class', () => {
    const board = fixture('usb-2l');
    const net = netNamed(board, 'D+');
    const wire = (points: readonly Point[]): Wire => ({ net, layer: 0, width: 1500, points, origin: 'router' });
    const routedWiring: Wiring = {
      wires: [wire([{ x: 25000, y: -90000 }, { x: 30000, y: -90000 }]), wire([{ x: 30000, y: -90000 }, { x: 36000, y: -90000 }])],
      vias: [],
    };
    expect(cleanupWiring(board, routedWiring).wires).toHaveLength(2);
    expect(cleanupWiring(board, routedWiring, () => 1500).wires).toEqual([wire([{ x: 25000, y: -90000 }, { x: 36000, y: -90000 }])]);
  });
});

describe('the escapes of a coupled pair', () => {
  const INTERLEAVED: RuleOptions = {
    diffPairs: [
      { positive: 'P1', negative: 'N1', gapUm: 200, maxUncoupledLengthUm: 10000 },
      { positive: 'P2', negative: 'N2', gapUm: 200, maxUncoupledLengthUm: 10000 },
    ],
  };

  it('are in conflict with a net that comes too close to one of them, and the pair is routed again away from it', () => {
    const board = fixture('interleaved');
    const context = contextOf(board, { diffPairs: INTERLEAVED.diffPairs?.slice(0, 1) ?? [] });
    const [p1, p2] = [netNamed(board, 'P1'), netNamed(board, 'P2')];
    const legs = coupledLegs(context, 0);
    for (const leg of legs) stamp(context, leg);
    expect(legs.map((leg) => conflictsOf(context, leg))).toEqual([0, 0]);
    // A short wire of P2 on the middle of the escape of P1 from its pad at x = 3000, which is far from the centre line.
    const [pad, launch] = legs[0].coupled?.copper.wires.find(({ points }) => points[0]?.x === 30_000)?.points ?? [];
    if (pad === undefined || launch === undefined) throw new Error('no escape');
    const { pitch } = context.lattice;
    const [ix, iy] = [Math.round((pad.x + launch.x) / 2 / pitch), Math.round((pad.y + launch.y) / 2 / pitch)];
    const foreign = along(context, p2, 0, [[ix, iy], [ix, iy + 1]]);
    stamp(context, foreign);
    // Both nets of the pair are in conflict.
    expect(conflictsOf(context, legs[0])).toBeGreaterThan(0);
    expect(conflictsOf(context, legs[1])).toBe(conflictsOf(context, legs[0]));
    // At the price of that conflict, the pair leaves its pads another way, which keeps the clearance from the wire.
    recordConflict(context, legs[0], false);
    for (const leg of legs) context.occupancy.unstamp({ net: leg.net, connections: [leg] });
    const again = coupledLegs(context, 0);
    const [a, b] = [pointOf(ix, iy, pitch), pointOf(ix, iy + 1, pitch)];
    const foreignWire: Wire = { net: p2, layer: 0, width: context.rules.wireWidth(p2), points: [a, b], origin: 'router' };
    const copper = again.flatMap(({ coupled }) => coupled?.copper.wires ?? []).map((wire) => ({ ...wire, net: p1 }));
    expect(closest({ wires: [...copper, foreignWire], vias: [] }, p1, p2)).toBeGreaterThanOrEqual(2000);
    for (const leg of again) stamp(context, leg);
    expect(again.map((leg) => conflictsOf(context, leg))).toEqual([0, 0]);
  });

  it('of pairs that cross each other are negotiated, so that both pairs are routed coupled without a short', async () => {
    const board = fixture('interleaved');
    const { wiring, conflicts } = await routed(board, INTERLEAVED);
    expect(conflicts).toBeGreaterThan(0);
    const report = verifyBoard(board, wiring, INTERLEAVED);
    expect([report.unrouted, report.routerIntroduced, report.constraints]).toEqual([0, [], []]);
  }, 120_000);
});

describe('the gap of a differential pair', () => {
  it('is kept by a net that is routed on its own from the input wire of its partner', async () => {
    const board = fixture('partner-wire');
    const advanced: RuleOptions = { diffPairs: [{ positive: 'P', negative: 'N', gapUm: 800 }] };
    const { wiring } = await routed(board, advanced);
    const report = verifyBoard(board, wiring, advanced);
    expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
    expect(closest({ wires: [...wiring.wires, ...board.wiring.wires], vias: [] }, netNamed(board, 'P'), netNamed(board, 'N'))).toBeGreaterThanOrEqual(8000);
  }, 30_000);

  it('makes an entry segment of the partner count a wire that is closer than the gap, though not than the clearance', () => {
    const board = fixture('usb-2l');
    const [dp, dn] = [netNamed(board, 'D+'), netNamed(board, 'D-')];
    // The pads of D- have long necks, which are entry segments.
    const context = contextOf(board, { diffPairs: [{ positive: 'D+', negative: 'D-', gapUm: 1500 }] }, new Set(board.nets[dn]?.pads));
    const entry = context.access.entries.find(({ net, anchor, end }) => net === dn && end.y < anchor.y);
    if (entry === undefined) throw new Error('D- has no entry segment down from its pad');
    // A wire of D+ along x, about 840 µm above the anchor of the entry segment: more than 150 µm of copper apart, less
    // than 1500.
    const { pitch } = context.lattice;
    const [ix, iy] = [Math.round(entry.anchor.x / pitch), Math.round((entry.anchor.y + 8400) / pitch)];
    stamp(context, along(context, dp, 0, [[ix - 1, iy], [ix, iy], [ix + 1, iy]]));
    expect(context.occupancy.entry(entry.id)).toBe(1);
  });

  it('is not kept on the coupled probe of two alike pairs, which counts the copper of either the same', () => {
    const board = fixture('congestion');
    const context = contextOf(board, { diffPairs: (RULES.congestion.diffPairs ?? []).map((pair) => ({ ...pair, gapUm: 500 })) });
    const [first, second] = context.profiles.pairs;
    if (first === undefined || second === undefined) throw new Error('no pairs');
    expect(second.wire).toBe(first.wire);
    const columns = Array.from({ length: context.lattice.nx * context.lattice.ny }, (_, column) => column);
    const covered = (net: NetId): number => {
      const routedNet = stamp(context, along(context, net, 0, [[100, -95], [101, -95], [102, -95]]));
      const count = columns.filter((column) => context.occupancy.wire(first.wire, 0, column) > 0).length;
      context.occupancy.unstamp(routedNet);
      return count;
    };
    expect(covered(second.positive)).toBe(covered(first.positive));
  });
});

describe('a conflict of a coupled pair', () => {
  it('raises the history of each wire profile of the pair once, and that of the vias of its nets of the padstack of the pair', () => {
    // A takes a through via or a blind one, and through vias have no way past In2.
    const dsn = readFixture('router/diff-pair/vias-4l.dsn')
      .replace('(use_via BlindTop)', '(use_via Through BlindTop)')
      .replace('(via Through BlindTop)', '(via Through BlindTop)\n    (keepout "" (polygon In2 0  0 0  30000 0  30000 -16000  0 -16000  0 0))');
    const { board } = loadBoard(dsn);
    const context = contextOf(board, { diffPairs: [{ positive: 'A+', negative: 'A-', gapUm: 200, maxUncoupledLengthUm: 5000 }] });
    const { profiles, lattice, occupancy } = context;
    const [ap, an, bp] = [netNamed(board, 'A+'), netNamed(board, 'A-'), netNamed(board, 'B+')];
    const [pair] = profiles.pairs;
    const [through, blind] = profiles.viasOf(ap);
    if (pair === undefined || through === undefined || blind === undefined) throw new Error('no pair');
    expect(profiles.wireOf(an)).toBe(profiles.wireOf(ap));
    const legs = coupledLegs(context, 0);
    const [via] = legs[0].coupled?.route.vias ?? [];
    if (via === undefined) throw new Error('no vias');
    expect(profiles.via[via.viaProfile]?.via).toBe(profiles.via[blind]?.via);
    for (const leg of legs) stamp(context, leg);
    // A wire of B+ along y on F, across the centre line of the pair where its vias are.
    const [ix, iy] = [lattice.ix0 + (via.column % lattice.nx), lattice.iy0 + Math.floor(via.column / lattice.nx)];
    stamp(context, along(context, bp, 0, [-3, -2, -1, 0, 1, 2, 3].map((dy) => [ix, iy + dy] as const)));
    expect(conflictsOf(context, legs[0])).toBeGreaterThan(0);
    recordConflict(context, legs[0], false);
    const { history } = occupancy;
    const columns = Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column);
    for (const slot of lattice.layers.keys()) {
      expect(columns.map((column) => history.wire(profiles.wireOf(ap), slot, column))).toEqual(columns.map((column) => history.wire(pair.wire, slot, column)));
    }
    expect(columns.some((column) => history.wire(pair.wire, 0, column) > 0)).toBe(true);
    // The probe covers both wires of the pair, so the history reaches a whole track of the finest class from its centre
    // line and its escapes, where that of a single wire reaches half of one unless it covers the tracks beside it too.
    const route = legs[0].coupled?.route;
    const centre = [...(route?.steps ?? []), ...(route?.escapes.flatMap(({ steps }) => steps) ?? [])].map(({ column }) => column);
    const nodesApart = (a: number, b: number): number =>
      Math.max(Math.abs((a % lattice.nx) - (b % lattice.nx)), Math.abs(Math.floor(a / lattice.nx) - Math.floor(b / lattice.nx)));
    const fromCentre = (column: number): number => Math.min(...centre.map((step) => nodesApart(column, step)));
    const raised = columns.filter((column) => history.wire(pair.wire, 0, column) > 0);
    expect(Math.max(...raised.map(fromCentre))).toBe(lattice.k);
    expect(columns.map((column) => history.via(blind, column))).toEqual(columns.map((column) => history.via(via.viaProfile, column)));
    expect(columns.some((column) => history.via(blind, column) > 0)).toBe(true);
    expect(columns.every((column) => history.via(through, column) === 0)).toBe(true);
  }, 30_000);
});

describe('a coupled pair after regions were refined', () => {
  it('is ripped whole when a wire of either net is dropped', async () => {
    const board = fixture('refine');
    const advanced: RuleOptions = { diffPairs: [{ positive: 'DP', negative: 'DN', gapUm: 250, maxUncoupledLengthUm: 5000 }] };
    const rules = resolveRules(board, advanced);
    const connectivityOf = (derived: Board) => netConnectivity(derived, EMPTY_WIRING);
    const maxLatticeNodes = 250_000;
    const session = createRouteSession(board, rules, connectivityOf(board), { ...limits, maxLatticeNodes }, { connectivityOf });
    await session.run({});
    const wiring = session.wiring();
    // P is only routed on a lattice over the region of the pocket, which is finer than that of the whole board.
    expect(session.pitch).toBeLessThan(buildLattice(board, buildProfiles(board, rules), { k: 4, maxLatticeNodes }).pitch);
    const report = verifyBoard(board, wiring, advanced);
    expect([report.unrouted, report.routerIntroduced, report.constraints]).toEqual([0, [], []]);
    const [dp, dn] = [netNamed(board, 'DP'), netNamed(board, 'DN')];
    expect(session.drop([{ kind: 'wire', index: wiring.wires.findIndex(({ net }) => net === dp) }])).toBe(2);
    const after = session.wiring();
    expect([dp, dn].map((net) => wiresOf(after, net).length)).toEqual([0, 0]);
    expect(verifyBoard(board, after, advanced).unrouted).toBe(2);
  }, 60_000);

  it.each([
    { name: 'lift', when: 'the net that refining routes passes one of its nets only, which lifts both' },
    { name: 'half-inside', when: 'only one of its nets is inside the region of the net that refining routes, which lifts neither' },
  ])('stays coupled and is ripped whole when $when', async ({ name }) => {
    const board = fixture(name);
    const advanced: RuleOptions = { diffPairs: [{ positive: 'DP', negative: 'DN', gapUm: 250, maxUncoupledLengthUm: 5000 }] };
    const rules = resolveRules(board, advanced);
    const connectivityOf = (derived: Board) => netConnectivity(derived, EMPTY_WIRING);
    const maxLatticeNodes = 250_000;
    const session = createRouteSession(board, rules, connectivityOf(board), { ...limits, maxLatticeNodes }, { connectivityOf });
    await session.run({});
    const wiring = session.wiring();
    // P is only routed on a lattice over the region of the pocket, with R lifted out of its way.
    expect(session.pitch).toBeLessThan(buildLattice(board, buildProfiles(board, rules), { k: 4, maxLatticeNodes }).pitch);
    const report = verifyBoard(board, wiring, advanced);
    expect([report.unrouted, report.routerIntroduced, report.constraints]).toEqual([0, [], []]);
    const [dp, dn] = [netNamed(board, 'DP'), netNamed(board, 'DN')];
    expect(session.drop([{ kind: 'wire', index: wiring.wires.findIndex(({ net }) => net === dp) }])).toBe(2);
    const after = session.wiring();
    expect([dp, dn].map((net) => wiresOf(after, net).length)).toEqual([0, 0]);
    expect(verifyBoard(board, after, advanced).unrouted).toBe(2);
  }, 60_000);
});
