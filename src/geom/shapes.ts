import type { Point } from './point.js';

/** A closed polygon of at least 3 points. The edge from the last point to the first is implicit. */
export interface Ring {
  readonly points: readonly Point[];
}

/**
 * The point set that a shape's radius inflates. A region is the even-odd fill of all its rings together,
 * so a window is just another ring; inverted, it is everything outside that fill. Points on a ring belong
 * to the region either way.
 */
export type Skeleton =
  | { readonly kind: 'point'; readonly at: Point }
  | { readonly kind: 'segment'; readonly a: Point; readonly b: Point }
  | { readonly kind: 'region'; readonly rings: readonly Ring[]; readonly inverted: boolean };

/** All points within `radius` of the skeleton. The radius is in units, not negative, and may end in .5. */
export interface Shape {
  readonly skeleton: Skeleton;
  readonly radius: number;
}

export interface BBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export function circle(at: Point, radius: number): Shape {
  return { skeleton: { kind: 'point', at }, radius };
}

/** The shape of a wire or an oval pad. It is a circle if `a` and `b` coincide. */
export function capsule(a: Point, b: Point, radius: number): Shape {
  if (a.x === b.x && a.y === b.y) return circle(a, radius);
  return { skeleton: { kind: 'segment', a, b }, radius };
}

export function region(rings: readonly Ring[], inverted = false): Shape {
  return { skeleton: { kind: 'region', rings, inverted }, radius: 0 };
}

/** The points whose bounding box is that of the skeleton, unless it is an inverted region. */
function extremePoints(skeleton: Skeleton): readonly Point[] {
  switch (skeleton.kind) {
    case 'point':
      return [skeleton.at];
    case 'segment':
      return [skeleton.a, skeleton.b];
    case 'region':
      return skeleton.rings.flatMap((ring) => ring.points);
  }
}

/** The bounding box of the shape, radius included. It is infinite on every side for an inverted region. */
export function bbox({ skeleton, radius }: Shape): BBox {
  if (skeleton.kind === 'region' && skeleton.inverted) {
    return { minX: -Infinity, minY: -Infinity, maxX: Infinity, maxY: Infinity };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of extremePoints(skeleton)) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX: minX - radius, minY: minY - radius, maxX: maxX + radius, maxY: maxY + radius };
}
