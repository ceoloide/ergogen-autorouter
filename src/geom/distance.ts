import { cross, dot, orient, sqDist, type Point } from './point.js';
import type { Ring, Shape, Skeleton } from './shapes.js';
import { atLeast } from './units.js';

/** Exactly 0 if p lies on the segment ab, which may be a single point. */
function pointSegmentDistance(p: Point, a: Point, b: Point): number {
  const along = dot(a, b, p);
  const sqLength = sqDist(a, b);
  if (along <= 0) return Math.sqrt(sqDist(a, p));
  if (along >= sqLength) return Math.sqrt(sqDist(b, p));
  return Math.abs(cross(a, b, p)) / Math.sqrt(sqLength);
}

function segmentSegmentDistance(a: Point, b: Point, c: Point, d: Point): number {
  if (orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0) return 0;
  // The segments do not cross, so an endpoint of one of them is nearest. It is at 0 if they touch.
  return Math.min(
    pointSegmentDistance(a, c, d),
    pointSegmentDistance(b, c, d),
    pointSegmentDistance(c, a, b),
    pointSegmentDistance(d, a, b),
  );
}

function forEachEdge(rings: readonly Ring[], visit: (a: Point, b: Point) => void): void {
  for (const { points } of rings) {
    let a = points.at(-1);
    for (const b of points) {
      if (a !== undefined) visit(a, b);
      a = b;
    }
  }
}

type Region = Extract<Skeleton, { kind: 'region' }>;

/** Whether the region covers p. Either answer may come out for a point on a ring, at distance 0. */
function covers({ rings, inverted }: Region, p: Point): boolean {
  let covered = inverted;
  // Each edge that a ray from p towards +x crosses flips the answer.
  forEachEdge(rings, (a, b) => {
    if ((a.y > p.y) !== (b.y > p.y) && (orient(a, b, p) > 0) === (b.y > a.y)) covered = !covered;
  });
  return covered;
}

/** The distance from p to the nearest point of the skeleton: 0 inside a region. */
export function pointSkeletonDistance(p: Point, s: Skeleton): number {
  switch (s.kind) {
    case 'point':
      return Math.sqrt(sqDist(p, s.at));
    case 'segment':
      return pointSegmentDistance(p, s.a, s.b);
    case 'region': {
      if (covers(s, p)) return 0;
      let nearest = Infinity;
      forEachEdge(s.rings, (a, b) => {
        nearest = Math.min(nearest, pointSegmentDistance(p, a, b));
      });
      return nearest;
    }
  }
}

function segmentRegionDistance(a: Point, b: Point, region: Region): number {
  // A segment that meets the region without touching a ring lies inside it as a whole.
  if (covers(region, a)) return 0;
  let nearest = Infinity;
  forEachEdge(region.rings, (c, d) => {
    nearest = Math.min(nearest, segmentSegmentDistance(a, b, c, d));
  });
  return nearest;
}

function regionRegionDistance(a: Region, b: Region): number {
  // Regions that meet without their rings touching: one of them covers a whole ring of the other.
  // This checks the rings of b, and `segmentRegionDistance` those of a.
  if (b.rings.some(({ points: [start] }) => start !== undefined && covers(a, start))) return 0;
  let nearest = Infinity;
  forEachEdge(a.rings, (c, d) => {
    nearest = Math.min(nearest, segmentRegionDistance(c, d, b));
  });
  return nearest;
}

/** The distance between two skeletons: 0 if they touch, cross or one contains the other. Symmetric. */
export function skeletonDistance(a: Skeleton, b: Skeleton): number {
  if (a.kind === 'point') return pointSkeletonDistance(a.at, b);
  if (b.kind === 'point') return pointSkeletonDistance(b.at, a);
  if (a.kind === 'segment') {
    return b.kind === 'segment' ? segmentSegmentDistance(a.a, a.b, b.a, b.b) : segmentRegionDistance(a.a, a.b, b);
  }
  return b.kind === 'segment' ? segmentRegionDistance(b.a, b.b, a) : regionRegionDistance(a, b);
}

/**
 * The copper gap between two shapes: the distance between their skeletons less both radii. A negative gap
 * means overlap but is not its depth: two overlapping regions have a gap of 0.
 */
export function gap(a: Shape, b: Shape): number {
  return skeletonDistance(a.skeleton, b.skeleton) - (a.radius + b.radius);
}

/** Whether p lies in the shape, within `EPS`. */
export function contains(shape: Shape, p: Point): boolean {
  return atLeast(shape.radius, pointSkeletonDistance(p, shape.skeleton));
}

/** Whether the shapes touch or overlap: their gap is at most `EPS`. */
export function intersects(a: Shape, b: Shape): boolean {
  return atLeast(0, gap(a, b));
}
