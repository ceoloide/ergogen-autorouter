import { describe, expect, it } from 'vitest';
import { contains, gap, intersects, pointSkeletonDistance, skeletonDistance } from '../../src/geom/distance.js';
import type { Point } from '../../src/geom/point.js';
import { capsule, circle, region, type Ring, type Shape, type Skeleton } from '../../src/geom/shapes.js';
import { EPS } from '../../src/geom/units.js';

const at = (x: number, y: number): Point => ({ x, y });
const square = (minX: number, minY: number, size: number): Ring => ({
  points: [at(minX, minY), at(minX + size, minY), at(minX + size, minY + size), at(minX, minY + size)],
});

const KINDS = ['point', 'segment', 'region', 'inverted region'] as const;
type Kind = (typeof KINDS)[number];

/** Random integers in [0, bound) from a fixed Lehmer sequence. */
function randomIntegers(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (state * 48271) % 2147483647;
    return state % bound;
  };
}

/**
 * A shape with coordinates in ±20. Rings may cross themselves and each other. The first ring of an inverted
 * region is an irregular outline near the border of the test area, which encloses most of the other shapes.
 */
function randomShape(kind: Kind, random: (bound: number) => number): Shape {
  // Half of the shapes are small, so that containment and wide gaps both occur.
  const size = random(2) === 0 ? 6 : 30;
  const x = random(41 - size) - 20;
  const y = random(41 - size) - 20;
  const point = (): Point => at(x + random(size), y + random(size));
  const ring = (): Ring => ({ points: Array.from({ length: 3 + random(3) }, point) });
  const radius = random(9) / 2;
  if (kind === 'point') return circle(point(), radius);
  if (kind === 'segment') return capsule(point(), point(), radius);
  const extraRings = Array.from({ length: random(2) }, ring);
  if (kind === 'region') return region([ring(), ...extraRings]);
  const inset = (): number => 20 - random(8);
  const outline = [at(-inset(), -inset()), at(inset(), -inset()), at(inset(), inset()), at(-inset(), inset())];
  return region([{ points: outline }, ...extraRings], true);
}

// The reference. It shares no formula with the kernel: it only evaluates point-to-point distances and
// counts how often a ray in a fixed oblique direction meets the edges.

/** The minimum over [0, 1] of a convex function, by sampling and zooming in on the best sample. */
function sampledMinimum(f: (t: number) => number): number {
  let low = 0;
  let width = 1;
  let best = Infinity;
  while (width > 1e-10) {
    const step = width / 5;
    let nearest = low;
    let nearestValue = Infinity;
    for (let i = 0; i <= 5; i++) {
      const value = f(low + i * step);
      if (value < nearestValue) {
        nearest = low + i * step;
        nearestValue = value;
      }
    }
    best = Math.min(best, nearestValue);
    low = Math.max(0, nearest - step);
    width = Math.min(1, nearest + step) - low;
  }
  return best;
}

type Edge = readonly [Point, Point];

function edgesOf(s: Skeleton): Edge[] {
  if (s.kind === 'point') return [[s.at, s.at]];
  if (s.kind === 'segment') return [[s.a, s.b]];
  return s.rings.flatMap(({ points }) =>
    points.map((b, i): Edge => [points.at(i - 1) ?? b, b]),
  );
}

function sampledEdgeDistance([a, b]: Edge, [c, d]: Edge): number {
  const alongFirst = (s: number): number => {
    const x = a.x + s * (b.x - a.x);
    const y = a.y + s * (b.y - a.y);
    const alongSecond = (t: number): number => Math.hypot(c.x + t * (d.x - c.x) - x, c.y + t * (d.y - c.y) - y);
    return c.x === d.x && c.y === d.y ? alongSecond(0) : sampledMinimum(alongSecond);
  };
  return a.x === b.x && a.y === b.y ? alongFirst(0) : sampledMinimum(alongFirst);
}

/** Whether p is inside a region, by the parity of the edges that a ray at an irrational slope crosses. */
function isInside(p: Point, s: Skeleton): boolean {
  if (s.kind !== 'region') return false;
  const slope = Math.SQRT2 - 1;
  const side = (q: Point): number => q.y - p.y - slope * (q.x - p.x);
  const crossings = edgesOf(s).filter(([a, b]) => {
    const t = side(a) / (side(a) - side(b));
    return side(a) > 0 !== side(b) > 0 && a.x + t * (b.x - a.x) > p.x;
  });
  return (crossings.length % 2 === 1) !== s.inverted;
}

/** Every grid point in and around the test area, and for a point or segment the samples along it. */
function samplePoints(s: Skeleton): Point[] {
  if (s.kind === 'region') {
    return Array.from({ length: 43 * 43 }, (_, i) => at((i % 43) - 21, Math.floor(i / 43) - 21));
  }
  return edgesOf(s).flatMap(([a, b]) =>
    Array.from({ length: 65 }, (_, i) => at(a.x + (i / 64) * (b.x - a.x), a.y + (i / 64) * (b.y - a.y))),
  );
}

function sampledDistance(a: Skeleton, b: Skeleton): number {
  const overlap =
    a.kind === 'region' && b.kind === 'region'
      ? samplePoints(a).some((p) => isInside(p, a) && isInside(p, b))
      : samplePoints(a.kind === 'region' ? b : a).some((p) => isInside(p, a) || isInside(p, b));
  if (overlap) return 0;
  return Math.min(...edgesOf(a).flatMap((e) => edgesOf(b).map((f) => sampledEdgeDistance(e, f))));
}

describe('gap', () => {
  const pairs = KINDS.flatMap((a, i) => KINDS.slice(i).map((b) => [a, b] as const));

  it.each(pairs)('equals a sampled reference: %s and %s', { timeout: 60_000 }, (kindA, kindB) => {
    const random = randomIntegers(20261216);
    let apart = 0;
    let touching = 0;
    for (let i = 0; i < 150; i++) {
      const a = randomShape(kindA, random);
      const b = randomShape(kindB, random);
      const distance = sampledDistance(a.skeleton, b.skeleton);
      const label = JSON.stringify([a, b]);
      expect(Math.abs(skeletonDistance(a.skeleton, b.skeleton) - distance), label).toBeLessThan(1e-6);
      expect(Math.abs(gap(a, b) - (distance - a.radius - b.radius)), label).toBeLessThan(1e-6);
      expect(gap(b, a), label).toBe(gap(a, b));
      if (distance > 1e-6) apart++;
      else touching++;
    }
    // Two inverted regions always meet, far outside both outlines.
    if (kindA !== 'inverted region') expect(apart).toBeGreaterThan(10);
    // A random point rarely hits a point or a segment; the next test covers that.
    if (kindA !== 'point' || kindB.includes('region')) expect(touching).toBeGreaterThan(5);
  });

  it('is exactly 0 between a point and a segment through it', () => {
    const wire = capsule(at(-7, 4), at(14, -5), 0);
    for (const p of [at(-7, 4), at(0, 1), at(7, -2), at(14, -5)]) expect(gap(circle(p, 0), wire)).toBe(0);
    expect(gap(circle(at(21, -8), 0), wire)).toBe(Math.sqrt(58));
    expect(gap(capsule(at(7, -2), at(21, -8), 0), wire)).toBe(0);
  });

  it('keeps its precision up to the coordinate bound', () => {
    // Scaling by a power of two and moving are exact in float64, so the result must scale exactly.
    const scale = 2 ** 19;
    const shift = 2 ** 24 - 1;
    const grow = (p: Point): Point => at(p.x * scale + shift, p.y * scale - shift);
    const growShape = ({ skeleton: s, radius }: Shape): Shape => {
      if (s.kind === 'point') return circle(grow(s.at), radius * scale);
      if (s.kind === 'segment') return capsule(grow(s.a), grow(s.b), radius * scale);
      return region(s.rings.map(({ points }) => ({ points: points.map(grow) })), s.inverted);
    };
    const random = randomIntegers(7);
    for (const kindA of KINDS) {
      for (const kindB of KINDS) {
        for (let i = 0; i < 100; i++) {
          const a = randomShape(kindA, random);
          const b = randomShape(kindB, random);
          expect(gap(growShape(a), growShape(b)), JSON.stringify([a, b])).toBe(gap(a, b) * scale);
        }
      }
    }
  });

  it('subtracts both radii and goes negative on overlap', () => {
    expect(gap(circle(at(0, 0), 1.5), circle(at(3, 4), 2))).toBe(1.5);
    expect(gap(circle(at(0, 0), 4), circle(at(3, 4), 2.5))).toBe(-1.5);
    expect(gap(capsule(at(0, 0), at(10, 0), 2), capsule(at(4, 7), at(4, 20), 1))).toBe(4);
    expect(gap(capsule(at(0, 0), at(10, 10), 2), capsule(at(0, 10), at(10, 0), 1))).toBe(-3);
  });

  it('is measured on the round shape, not on a polygon around it', () => {
    // The closest points lie at an angle that no regular polygon approximation has a vertex at.
    expect(gap(circle(at(0, 0), 65), circle(at(5 * 33, 5 * 56), 130))).toBe(5 * 65 - 195);
    expect(gap(capsule(at(-100, 0), at(0, 0), 65), circle(at(5 * 33, 5 * 56), 130))).toBe(5 * 65 - 195);
  });
});

describe('regions', () => {
  const outer = square(0, 0, 100);
  const window = square(40, 40, 20);
  const second = square(200, 0, 100);

  it('leave out a window', () => {
    const { skeleton } = region([outer, window]);
    expect(pointSkeletonDistance(at(20, 50), skeleton)).toBe(0);
    expect(pointSkeletonDistance(at(50, 45), skeleton)).toBe(5);
    expect(contains(region([outer, window]), at(50, 45))).toBe(false);
    expect(gap(region([outer, window]), circle(at(50, 50), 3))).toBe(7);
    expect(gap(region([outer, window]), capsule(at(45, 50), at(55, 50), 1))).toBe(4);
    expect(gap(region([outer, window]), region([square(45, 45, 5)]))).toBe(5);
  });

  it('cover two disjoint outlines', () => {
    const both = region([outer, second]);
    expect(contains(both, at(50, 50))).toBe(true);
    expect(contains(both, at(250, 50))).toBe(true);
    expect(pointSkeletonDistance(at(130, 50), both.skeleton)).toBe(30);
  });

  it('cover the outside when inverted', () => {
    const { skeleton } = region([outer, second], true);
    expect(pointSkeletonDistance(at(150, 50), skeleton)).toBe(0);
    expect(pointSkeletonDistance(at(-1000, 50), skeleton)).toBe(0);
    expect(pointSkeletonDistance(at(30, 50), skeleton)).toBe(30);
    expect(pointSkeletonDistance(at(290, 50), skeleton)).toBe(10);
    expect(pointSkeletonDistance(at(50, 50), region([outer, window], true).skeleton)).toBe(0);
  });

  it('are at 0 from a point on a ring, inverted or not', () => {
    for (const inverted of [false, true]) {
      const { skeleton } = region([{ points: [at(0, 0), at(6, 3), at(0, 9)] }], inverted);
      for (const p of [at(0, 0), at(6, 3), at(0, 9), at(2, 1), at(4, 5), at(0, 4)]) {
        expect(pointSkeletonDistance(p, skeleton), JSON.stringify(p)).toBe(0);
      }
    }
  });

  it('count a ray through a vertex once', () => {
    const diamond = region([{ points: [at(10, 0), at(0, 10), at(-10, 0), at(0, -10)] }]);
    expect(contains(diamond, at(-5, 0))).toBe(true);
    expect(contains(diamond, at(-20, 0))).toBe(false);
    expect(contains(diamond, at(-20, 10))).toBe(false);
    expect(contains(diamond, at(-20, -10))).toBe(false);
  });

  it('are at 0 when one contains the other, in either order', () => {
    const inner = region([square(45, 45, 5)]);
    expect(gap(region([outer]), inner)).toBe(0);
    expect(gap(inner, region([outer]))).toBe(0);
    // Only the second ring of the first region is contained.
    const partly = region([square(500, 500, 5), square(45, 45, 5)]);
    expect(gap(partly, region([outer]))).toBe(0);
    expect(gap(region([outer]), partly)).toBe(0);
  });
});

describe('tolerance', () => {
  // The points (EPS, 0) and ABOVE are off the unit grid on purpose: no grid distance is exactly EPS.
  const ABOVE = EPS * (1 + Number.EPSILON);

  it('contains a point up to exactly EPS outside', () => {
    expect(contains(circle(at(0, 0), 5 - EPS), at(3, 4))).toBe(true);
    expect(contains(circle(at(0, 0), 5 - EPS - 1e-12), at(3, 4))).toBe(false);
    expect(contains(circle(at(0, 0), 0), at(EPS, 0))).toBe(true);
    expect(contains(circle(at(0, 0), 0), at(ABOVE, 0))).toBe(false);
  });

  it('intersects up to a gap of exactly EPS', () => {
    const dot = circle(at(0, 0), 0);
    expect(gap(dot, circle(at(EPS, 0), 0))).toBe(EPS);
    expect(intersects(dot, circle(at(EPS, 0), 0))).toBe(true);
    expect(gap(dot, circle(at(ABOVE, 0), 0))).toBeGreaterThan(EPS);
    expect(intersects(dot, circle(at(ABOVE, 0), 0))).toBe(false);
  });

  it('decides between grid points at 1/√(n² + 1) on both sides of EPS', () => {
    // (1, 0) is at 1/√(n² + 1) from the line through (0, 0) and (n, 1).
    const p = at(1, 0);
    expect(contains(capsule(at(0, 0), at(1000, 1), 0), p)).toBe(true);
    expect(contains(capsule(at(0, 0), at(999, 1), 0), p)).toBe(false);
    expect(intersects(capsule(at(0, 0), at(1000, 1), 0), circle(p, 0))).toBe(true);
    expect(intersects(capsule(at(0, 0), at(999, 1), 0), circle(p, 0))).toBe(false);
  });

  it('counts touching copper as an intersection', () => {
    expect(intersects(circle(at(0, 0), 2.5), circle(at(5, 0), 2.5))).toBe(true);
    expect(intersects(circle(at(0, 0), 2.5), circle(at(5, 0), 2))).toBe(false);
  });
});
