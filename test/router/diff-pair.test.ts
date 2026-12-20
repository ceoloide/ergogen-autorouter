import { describe, expect, it } from 'vitest';
import { gap } from '../../src/geom/distance.js';
import { type Point, sqDist } from '../../src/geom/point.js';
import { capsule } from '../../src/geom/shapes.js';
import { type Board, EMPTY_WIRING, type NetId, type Wire, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { type AdvancedRuleOptions, resolveRules } from '../../src/model/rules.js';
import { buildAccess } from '../../src/router/access.js';
import { cleanupWiring } from '../../src/router/cleanup.js';
import { buildLattice } from '../../src/router/lattice.js';
import { DEFAULT_SEED, netOrder } from '../../src/router/net-order.js';
import { type Profiles, buildProfiles } from '../../src/router/profiles.js';
import { type RouteLimits, type RouteSession, createRouteSession } from '../../src/router/route.js';
import { buildStaticMaps } from '../../src/router/static-maps.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoardWithConstraints } from '../../src/verify/verify.js';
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
 */
const fixture = (name: string): Board => {
  const { board, diagnostics } = loadBoard(readFixture(`router/diff-pair/${name}.dsn`));
  if (diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));
  return board;
};

const RULES: Readonly<Record<'usb-2l' | 'vias-4l' | 'congestion', AdvancedRuleOptions>> = {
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

async function routed(board: Board, advanced: AdvancedRuleOptions, routeLimits = limits): Promise<{ session: RouteSession; wiring: Wiring; conflicts: number }> {
  const session = createRouteSession(board, resolveRules(board, {}, advanced), netConnectivity(board, EMPTY_WIRING), routeLimits);
  let conflicts = 0;
  await session.run({ onProgress: (progress) => (conflicts = Math.max(conflicts, progress.conflicts)) });
  return { session, wiring: session.wiring(), conflicts };
}

const wiresOf = (wiring: Wiring, net: NetId): Wire[] => wiring.wires.filter((wire) => wire.net === net);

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
    const rules = resolveRules(board, {}, RULES['usb-2l']);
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
    const usbProfiles = buildProfiles(usb, resolveRules(usb, {}, RULES['usb-2l']));
    const [dp, dn, vbus, gnd] = ['D+', 'D-', 'VBUS', 'GND'].map((name) => usbProfiles.wireOf(netNamed(usb, name)));
    expect(new Set([dp, dn, vbus])).toHaveProperty('size', 3);
    expect(gnd).toBe(vbus);
    const congested = fixture('congestion');
    const profiles = buildProfiles(congested, resolveRules(congested, {}, RULES.congestion));
    expect(new Set(['S1', 'P1', 'N1', 'P2', 'N2', 'S2'].map((name) => profiles.wireOf(netNamed(congested, name))))).toEqual(new Set([0]));
    // Alike pairs share their coupled probes.
    expect(profiles.pairs.map(({ wire }) => wire)).toEqual([1, 1]);
    expect(profiles.pairs.map(({ vias }) => vias)).toEqual([[1], [1]]);
  });

  it('are nothing with an empty list of pairs, down to every node of every map', () => {
    for (const name of ['usb-2l', 'vias-4l', 'congestion'] as const) {
      const board = fixture(name);
      const [without, empty] = [resolveRules(board), resolveRules(board, {}, { diffPairs: [] })];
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
      const report = verifyBoardWithConstraints(board, wiring, {}, advanced);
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
    const report = verifyBoardWithConstraints(board, apart, {}, RULES['usb-2l']);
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
      expect(verifyBoardWithConstraints(board, after, {}, RULES[name]).unrouted).toBe(2);
    }
  }, 30_000);

  it('rips both nets together when conflicts are left at the last pass', async () => {
    const board = fixture('congestion');
    const advanced = RULES.congestion;
    const { wiring } = await routed(board, advanced, { ...limits, maxPasses: 1 });
    const report = verifyBoardWithConstraints(board, wiring, {}, advanced);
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
