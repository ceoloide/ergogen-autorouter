import { describe, expect, it } from 'vitest';
import { GUARD, MAX_COORD } from '../../src/geom/units.js';
import type { Board } from '../../src/model/board.js';
import { resolveRules } from '../../src/model/rules.js';
import { type Lattice, buildLattice, columnOf, pitchFor, pointOf, rho } from '../../src/router/lattice.js';
import { buildProfiles } from '../../src/router/profiles.js';
import { type Sections, buildClean, dsn } from '../model/build/dsn.js';

const PADS: Sections = {
  placement: '(component I (place J1 0 0 front 0))',
  library: '(image I (pin P 1 1000 1000) (pin P 2 4000 3000)) (padstack P (shape (circle F 1000)))',
  network: '(net A (pins J1-1 J1-2))',
};

const boundary = (x0: number, y0: number, x1: number, y1: number): string =>
  `(boundary (path pcb 0 ${x0} ${y0} ${x1} ${y0} ${x1} ${y1} ${x0} ${y1} ${x0} ${y0}))`;

const inside = (box: string, sections: Sections = {}): Board => buildClean(dsn({ ...PADS, structure: box, ...sections }));

const lattice = (board: Board, maxLatticeNodes = Infinity, k: Lattice['k'] = 4): Lattice =>
  buildLattice(board, buildProfiles(board, resolveRules(board)), { k, maxLatticeNodes });

const nodeCount = ({ nx, ny, layers }: Lattice): number => nx * ny * layers.length;

describe('pitchFor and rho', () => {
  it('gives the pitch of 200/200 rules', () => {
    expect(pitchFor(4000, 4)).toBe(1017);
    expect(pitchFor(4000, 8)).toBe(503);
  });

  it('rho is the distance of the ends of a diagonal edge whose middle is at R', () => {
    expect(rho(0, 1000)).toBeCloseTo(Math.sqrt(500_000), 9);
    expect(rho(4002, 1017)).toBeCloseTo(4066.1, 1);
  });

  it.each([2, 4, 8, 16] as const)('gives the smallest pitch at which parallel wires are legal %d nodes apart', (k) => {
    for (let finest = 100; finest <= 30_000; finest += 37) {
      const pitch = pitchFor(finest, k);
      expect(k * pitch).toBeGreaterThanOrEqual(rho(finest + GUARD, pitch));
      expect(k * (pitch - 1)).toBeLessThan(rho(finest + GUARD, pitch - 1));
    }
  });
});

describe('buildLattice', () => {
  it('covers an enforced outline with the nodes at multiples of the pitch', () => {
    expect(lattice(inside(boundary(-100, 0, 5000, 4000)))).toEqual({ pitch: 1017, k: 4, ix0: 0, iy0: 0, nx: 50, ny: 40, layers: [0, 1] });
    expect(lattice(inside(boundary(-1000, -305.1, 5000, 4000)))).toMatchObject({ ix0: -9, iy0: -3, nx: 59, ny: 43 });
  });

  it('numbers the columns so that columnOf and pointOf are inverse', () => {
    const found = lattice(inside(boundary(-1000, -305.1, 5000, 4000)));
    expect(pointOf(found, 0)).toEqual({ x: -9153, y: -3051 });
    expect(pointOf(found, columnOf(found, 0, 0))).toEqual({ x: 0, y: 0 });
    const columns = Array.from({ length: found.nx * found.ny }, (_, column) => column);
    expect(columns.map((column) => pointOf(found, column)).map(({ x, y }) => columnOf(found, x / 1017, y / 1017))).toEqual(columns);
  });

  it('does not move when the bounding box changes', () => {
    const nodes = (found: Lattice): Set<string> =>
      new Set(Array.from({ length: found.nx * found.ny }, (_, column) => Object.values(pointOf(found, column)).join()));
    const large = lattice(inside(boundary(-777.7, -1234.5, 9000, 8000)));
    const small = lattice(inside(boundary(10.3, 33.3, 5000.1, 4000.7)));
    expect(large.pitch).toBe(small.pitch);
    const all = nodes(large);
    expect([...nodes(small)].filter((node) => !all.has(node))).toEqual([]);
  });

  it('leaves room around the content of a board without an outline', () => {
    const { pitch, ix0, iy0, nx, ny } = lattice(inside(''));
    const margin = 40_000; // 10 tracks of 200 + 200 µm
    const within = (node: number, limit: number): void => {
      expect(Math.abs(node * pitch - limit)).toBeLessThan(pitch);
    };
    within(ix0, 5000 - margin);
    within(iy0, 5000 - margin);
    within(ix0 + nx - 1, 45_000 + margin);
    within(iy0 + ny - 1, 35_000 + margin);
  });

  it('includes an outline that is not enforced, the input wiring and the pads', () => {
    // The pad at (4000, 3000) is outside the outline.
    const board = buildClean(dsn({ ...PADS, wiring: '(wire (path B 200 0 -5000 0 0)(net A)) (via V 0 9000)(net A)' }));
    const outline = inside(boundary(0, 0, 8000, 2000), { placement: '(component I (place J1 0 0 front 0))', network: '(net A (pins J1-1)) (net B (pins J1-2))' }).outline;
    if (outline === null) throw new Error('the board must have an outline');
    const { pitch, ix0, iy0, nx, ny } = lattice({ ...board, outline: { ...outline, enforced: false } });
    expect((ix0 + nx - 1) * pitch).toBeGreaterThan(80_000);
    expect(iy0 * pitch).toBeLessThan(-51_000);
    expect((iy0 + ny - 1) * pitch).toBeGreaterThan(93_000);
    expect(ix0 * pitch).toBeLessThan(-3000);
  });

  it('keeps every node a valid coordinate at the rim of the coordinate range', () => {
    const board = inside('', { library: '(image I (pin P 1 -3355000 0) (pin P 2 3355000 0)) (padstack P (shape (circle F 10)))' });
    const found = lattice(board, 1e6);
    for (const { x } of [pointOf(found, 0), pointOf(found, found.nx - 1)]) expect(Math.abs(x)).toBeLessThan(MAX_COORD);
  });

  it('has one node on an empty board', () => {
    const { nx, ny } = lattice(buildClean(dsn({ rule: '(rule (width 0) (clearance 0))' })));
    expect([nx, ny]).toEqual([1, 1]);
  });

  it('has the routable layers only', () => {
    const board = inside(boundary(0, 0, 5000, 4000));
    const layers = [true, false, true, true].map((routable, id) => ({ id, name: `L${id}`, type: 'power' as const, routable }));
    expect(lattice({ ...board, layers }).layers).toEqual([0, 2, 3]);
  });
});

describe('the cap on nodes', () => {
  const board = inside(boundary(-1000, -2000, 5000, 4000));

  it('leaves the pitch alone up to maxLatticeNodes', () => {
    const free = lattice(board);
    expect(lattice(board, nodeCount(free))).toEqual(free);
    expect(lattice(board, nodeCount(free) - 1).pitch).toBeGreaterThan(free.pitch);
  });

  it.each([6000, 1000, 100, 7, 2])('grows the pitch to fit %d nodes, the same on every run', (cap) => {
    const found = lattice(board, cap);
    expect(found.pitch).toBeGreaterThan(1017);
    expect(Number.isInteger(found.pitch)).toBe(true);
    expect(nodeCount(found)).toBeLessThanOrEqual(cap);
    expect(nodeCount(found)).toBeGreaterThan(0);
    expect(lattice(board, cap)).toEqual(found);
  });

  it('does not grow the pitch much further than needed', () => {
    expect(nodeCount(lattice(board, 6000))).toBeGreaterThan(0.9 * 6000);
  });

  it.each([1, 0, -1, NaN])('throws when %d nodes are not one per layer', (cap) => {
    expect(() => lattice(board, cap)).toThrow(RangeError);
  });
});
