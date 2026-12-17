/**
 * A point on the unit grid. The functions below are exact for integer coordinates below `MAX_COORD`:
 * differences stay below 2^26, products below 2^52 and their sums below 2^53.
 */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** The cross product (b - a) × (c - a), twice the signed area of the triangle abc. */
export function cross(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/** The dot product (b - a) · (c - a). */
export function dot(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.x - a.x) + (b.y - a.y) * (c.y - a.y);
}

/** 1 if abc turns counter-clockwise (y up), -1 if clockwise, 0 if the points are collinear. */
export function orient(a: Point, b: Point, c: Point): -1 | 0 | 1 {
  const area = cross(a, b, c);
  return area > 0 ? 1 : area < 0 ? -1 : 0;
}

/** The squared distance between a and b. */
export function sqDist(a: Point, b: Point): number {
  return dot(a, b, b);
}
