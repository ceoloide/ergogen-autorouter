import { describe, expect, it } from 'vitest';
import type { BBox } from '../../src/geom/shapes.js';
import { EMPTY_WIRING, type NetConnectivity, type Via, type Wire, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { resolveRules } from '../../src/model/rules.js';
import { buildLattice, pitchFor } from '../../src/router/lattice.js';
import { buildProfiles } from '../../src/router/profiles.js';
import { batchWiring, buildSubLattice, joinedCopper, netsInside, netsNear, ownersOf, unroutedClusters, withFrozen } from '../../src/router/sublattice.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { netNamed } from '../fixtures/router/search/boards.js';

// 100 by 20 mm, one layer. Net A has pads at x 10 and 20 mm, net B at x 15 mm, above and below them, and net C at x 80
// and 90 mm. Wires are 0.2 mm, with 0.2 mm of clearance.
const { board } = loadBoard(`(pcb clusters (resolution um 10) (unit um)
  (structure (layer F (type signal)) (boundary (path pcb 0 0 0 100000 0 100000 20000 0 20000 0 0)) (via V) (rule (width 200) (clearance 200)))
  (placement ${[
    ['A1', 10000, 10000],
    ['A2', 20000, 10000],
    ['B1', 15000, 5000],
    ['B2', 15000, 15000],
    ['C1', 80000, 10000],
    ['C2', 90000, 10000],
  ]
    .map(([ref, x, y]) => `(component Pad (place ${ref} ${x} ${y} front 0))`)
    .join(' ')})
  (library (image Pad (pin Round 1 0 0)) (padstack Round (shape (circle F 500))) (padstack V (shape (circle F 600))))
  (network (net A (pins A1-1 A2-1)) (net B (pins B1-1 B2-1)) (net C (pins C1-1 C2-1)))
  (wiring))`);
const profiles = buildProfiles(board, resolveRules(board));
const [A, B, C] = [netNamed(board, 'A'), netNamed(board, 'B'), netNamed(board, 'C')];
const unrouted = (wiring: Wiring): readonly NetConnectivity[] => netConnectivity(withFrozen(board, wiring), EMPTY_WIRING);
const wire = (net: number | undefined, ...points: [number, number][]): Wire => ({
  net: net ?? null,
  layer: 0,
  width: 2000,
  points: points.map(([x, y]) => ({ x, y })),
  origin: 'router',
});

describe('a sub-lattice', () => {
  const region = { minX: 50_000, minY: 50_000, maxX: 250_000, maxY: 150_000 };

  it('has the nodes of the lattice of the whole board that are in its region', () => {
    const whole = buildLattice(board, profiles, { k: 8, maxLatticeNodes: Infinity });
    const sub = buildSubLattice(board, profiles, region, 8, Infinity);
    if (sub === null) throw new Error('the region must fit');
    expect(sub.pitch).toBe(pitchFor(profiles.finest, 8));
    expect(sub.pitch).toBe(whole.pitch);
    expect(sub.ix0 * sub.pitch).toBeGreaterThanOrEqual(region.minX);
    expect((sub.ix0 - 1) * sub.pitch).toBeLessThan(region.minX);
    expect((sub.ix0 + sub.nx - 1) * sub.pitch).toBeLessThanOrEqual(region.maxX);
    expect((sub.iy0 + sub.ny) * sub.pitch).toBeGreaterThan(region.maxY);
  });

  it('keeps to the routing area', () => {
    const sub = buildSubLattice(board, profiles, { minX: -1e7, minY: -1e7, maxX: 1e7, maxY: 1e7 }, 4, Infinity);
    expect(sub).toEqual(buildLattice(board, profiles, { k: 4, maxLatticeNodes: Infinity }));
  });

  it('is not coarsened, but refused if it has too many nodes', () => {
    const sub = buildSubLattice(board, profiles, region, 16, Infinity);
    if (sub === null) throw new Error('the region must fit');
    const nodes = sub.nx * sub.ny;
    expect(buildSubLattice(board, profiles, region, 16, nodes)).toEqual(sub);
    expect(buildSubLattice(board, profiles, region, 16, nodes - 1)).toBeNull();
  });
});

describe('the clusters of unrouted nets', () => {
  const anywhere = (): boolean => true;
  /** Whether the box is at most this wide. */
  const narrower = (width: number) => (box: BBox): boolean => box.maxX - box.minX <= width;

  it('merge the nets whose regions overlap, and leave the others apart', () => {
    const clusters = unroutedClusters(board, profiles, unrouted(EMPTY_WIRING), anywhere);
    expect(clusters.map(({ nets }) => nets)).toEqual([[A, B], [C]]);
    const [near, far] = clusters;
    // 24 tracks of the finest profile, 0.4 mm, around the pads, which have a radius of 0.25 mm.
    expect(near?.box).toEqual({ minX: 100_000 - 2500 - 96_000, minY: 50_000 - 2500 - 96_000, maxX: 200_000 + 2500 + 96_000, maxY: 150_000 + 2500 + 96_000 });
    expect(far?.box.minX).toBe(800_000 - 2500 - 96_000);
  });

  it('leave out the nets that are connected, also by frozen copper', () => {
    const frozen = { wires: [wire(A, [100_000, 100_000], [200_000, 100_000])], vias: [] };
    const clusters = unroutedClusters(withFrozen(board, frozen), profiles, unrouted(frozen), anywhere);
    expect(clusters.map(({ nets }) => nets)).toEqual([[B], [C]]);
  });

  it('cover the frozen copper of a net that is still missing a connection', () => {
    // Half of the way from C1 towards C2, and back to x 30 mm.
    const frozen = { wires: [wire(C, [800_000, 100_000], [850_000, 100_000], [850_000, 150_000], [300_000, 150_000])], vias: [] };
    const clusters = unroutedClusters(withFrozen(board, frozen), profiles, unrouted(frozen), anywhere);
    expect(clusters.map(({ nets }) => nets)).toEqual([[A, B, C]]);
  });

  it('do not merge into a region that does not fit', () => {
    // The region of A is 29.7 by 19.7 mm, that of B 19.7 by 29.7 mm, and both together 29.7 by 29.7 mm.
    const smallerThan = (area: number) => ({ minX, minY, maxX, maxY }: BBox): boolean => (maxX - minX) * (maxY - minY) < area;
    const clusters = unroutedClusters(board, profiles, unrouted(EMPTY_WIRING), smallerThan(600 * 10_000 ** 2));
    expect(clusters.map(({ nets }) => nets)).toEqual([[A], [B], [C]]);
    expect(clusters[0]?.box.maxX).toBeGreaterThan(clusters[1]?.box.minX ?? Infinity);
  });

  it('take the nearest two parts of a net whose whole region does not fit, or leave it out', () => {
    // A third pad of C, at x 50 mm, makes the region of C 41.9 mm wide; C2 and the new pad are nearest.
    const { board: wider } = loadBoard(`(pcb three (resolution um 10) (unit um)
      (structure (layer F (type signal)) (boundary (path pcb 0 0 0 100000 0 100000 20000 0 20000 0 0)) (via V) (rule (width 200) (clearance 200)))
      (placement (component Pad (place C1 50000 10000 front 0)) (component Pad (place C2 80000 10000 front 0)) (component Pad (place C3 90000 10000 front 0)))
      (library (image Pad (pin Round 1 0 0)) (padstack Round (shape (circle F 500))) (padstack V (shape (circle F 600))))
      (network (net C (pins C1-1 C2-1 C3-1))) (wiring))`);
    const ofWider = netConnectivity(wider, EMPTY_WIRING);
    const [cluster] = unroutedClusters(wider, buildProfiles(wider, resolveRules(wider)), ofWider, narrower(300_000));
    expect(cluster?.box).toEqual({ minX: 800_000 - 2500 - 96_000, minY: 100_000 - 2500 - 96_000, maxX: 900_000 + 2500 + 96_000, maxY: 100_000 + 2500 + 96_000 });
    expect(unroutedClusters(wider, buildProfiles(wider, resolveRules(wider)), ofWider, narrower(200_000))).toEqual([]);
  });
});

describe('the copper of other nets near a cluster', () => {
  // From B1 to B2, between the pads of A, and on to x 50 mm.
  const across = { net: B, wiring: { wires: [wire(B, [150_000, 50_000], [150_000, 150_000])], vias: [] } };
  const onwards = { net: B, wiring: { wires: [wire(B, [150_000, 150_000], [500_000, 150_000])], vias: [] } };
  const far = { net: C, wiring: { wires: [wire(C, [800_000, 100_000], [900_000, 100_000])], vias: [] } };
  const ofA = { nets: [A], box: { minX: 0, minY: 0, maxX: 300_000, maxY: 200_000 } };

  it('is inside its region if all copper of a net is', () => {
    expect(netsInside(board, ofA, [across, far])).toEqual([B]);
    expect(netsInside(board, ofA, [across, onwards, far])).toEqual([]);
    expect(netsInside(board, { ...ofA, nets: [A, B] }, [across])).toEqual([]);
  });

  it('is near copper that comes within the distance of it', () => {
    // A straight wire from A1 to A2 crosses B; C is 60 mm away.
    const straight = [{ net: A, wiring: { wires: [wire(A, [100_000, 100_000], [200_000, 100_000])], vias: [] } }];
    expect(netsNear(board, [across, far], straight, 4000)).toEqual([B]);
    // A wire below B1 is 1 mm from it, wire edges 0.8 mm apart: near within 1 mm, not within 0.5 mm.
    const below = [{ net: A, wiring: { wires: [wire(A, [100_000, 40_000], [200_000, 40_000])], vias: [] } }];
    expect(netsNear(board, [across], below, 10_000)).toEqual([B]);
    expect(netsNear(board, [across], below, 5000)).toEqual([]);
  });
});

describe('frozen copper', () => {
  it('is input of the derived board only', () => {
    const routed = wire(A, [100_000, 100_000], [200_000, 100_000]);
    const derived = withFrozen(board, { wires: [routed], vias: [] });
    expect(derived.wiring.wires).toEqual([{ ...routed, origin: 'input' }]);
    expect(board.wiring).toEqual(EMPTY_WIRING);
    expect(routed.origin).toBe('router');
    expect(withFrozen(board, EMPTY_WIRING)).toBe(board);
  });

  it('anchors the copper of a later batch, which is cleaned on its own', () => {
    const across = wire(A, [100_000, 100_000], [200_000, 100_000]);
    // A2 is joined again, from the middle of the first wire, by a detour above it that ends in that wire. A branch that
    // leads nowhere is removed.
    const detour = wire(A, [150_000, 100_000], [150_000, 130_000], [200_000, 130_000], [200_000, 100_000]);
    const deadEnd = wire(A, [150_000, 100_000], [140_000, 90_000]);
    const wiring = batchWiring(board, [[{ net: A, wiring: { wires: [across], vias: [] } }], [{ net: A, wiring: { wires: [detour, deadEnd], vias: [] } }]]);
    expect(wiring.wires).toEqual([across, detour]);
    // Each batch on its own: the first one is cleaned against the board alone.
    expect(batchWiring(board, [[{ net: A, wiring: { wires: [deadEnd], vias: [] } }]])).toEqual(EMPTY_WIRING);
  });
});

describe('copper of several connections', () => {
  const via = (net: number | undefined, x: number): Via => ({ net: net ?? null, at: { x, y: 100_000 }, via: 0, origin: 'router' });

  it('has one via of a net at a point', () => {
    const one = { wires: [], vias: [via(A, 100_000), via(B, 100_000)] };
    const other = { wires: [], vias: [via(A, 100_000), via(A, 110_000)] };
    expect(joinedCopper([one, other]).vias).toEqual([via(A, 100_000), via(B, 100_000), via(A, 110_000)]);
  });

  it('is owned where centre lines overlap over some length, or a via is at the same point', () => {
    const coppers: Wiring[] = [
      { wires: [wire(A, [0, 0], [100, 0])], vias: [] },
      { wires: [wire(A, [100, 0], [200, 0])], vias: [via(A, 100_000)] },
      { wires: [wire(A, [50, -50], [50, 50])], vias: [] },
    ];
    expect(ownersOf(coppers, { wire: wire(A, [50, 0], [150, 0]) })).toEqual([0, 1]);
    expect(ownersOf(coppers, { wire: wire(A, [100, 0], [100, 50]) })).toEqual([]);
    expect(ownersOf(coppers, { via: via(A, 100_000) })).toEqual([1]);
  });
});
