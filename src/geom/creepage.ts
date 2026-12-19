import { gap, pointSkeletonDistance, skeletonDistance } from './distance.js';
import { cross, dot, orient, sqDist, type Point } from './point.js';
import { type BBox, type Ring, type Shape, type Skeleton, bbox } from './shapes.js';
import { EPS } from './units.js';

/** A convex part of a skeleton: a point if `a` and `b` coincide, else a segment. */
interface Part {
  readonly a: Point;
  readonly b: Point;
}

/** A region is the union of its edges and its inside; a path that reaches an edge has reached the region. */
function partsOf(skeleton: Skeleton): Part[] {
  switch (skeleton.kind) {
    case 'point':
      return [{ a: skeleton.at, b: skeleton.at }];
    case 'segment':
      return [{ a: skeleton.a, b: skeleton.b }];
    case 'region':
      return skeleton.rings.flatMap(({ points }) => points.map((b, index): Part => ({ a: points.at(index - 1) ?? b, b })));
  }
}

/** A point of the skeleton, to tell on which side of each barrier it is. */
function anchorOf(skeleton: Skeleton): Point | undefined {
  switch (skeleton.kind) {
    case 'point':
      return skeleton.at;
    case 'segment':
      return skeleton.a;
    case 'region':
      return skeleton.rings[0]?.points[0];
  }
}

const distance = (p: Point, q: Point): number => Math.sqrt(sqDist(p, q));

const lerp = ({ a, b }: Part, t: number): Point => ({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });

/** Where along the part the point projects, clamped to the part: 0 at `a`, 1 at `b`. */
function along(part: Part, p: Point): number {
  const sqLength = sqDist(part.a, part.b);
  return sqLength === 0 ? 0 : Math.min(1, Math.max(0, dot(part.a, part.b, p) / sqLength));
}

/** The point of the part that is nearest to p. It is unique, as the part is convex. */
const nearestOn = (part: Part, p: Point): Point => lerp(part, along(part, p));

/** Whether p lies inside the ring, by the parity of the edges that a ray towards +x crosses. Not for a point on the ring. */
function inside({ points }: Ring, p: Point): boolean {
  let result = false;
  let a = points.at(-1);
  for (const b of points) {
    if (a !== undefined && (a.y > p.y) !== (b.y > p.y) && (orient(a, b, p) > 0) === (b.y > a.y)) result = !result;
    a = b;
  }
  return result;
}

const overlap = (a: BBox, b: BBox): boolean => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

const boxOf = (points: readonly Point[]): BBox => bbox({ skeleton: { kind: 'region', rings: [{ points }], inverted: false }, radius: 0 });

/** The rings that a path within the search box may meet, and the side of each that the path must keep to. */
class Barriers {
  readonly edges: readonly Part[];
  readonly vertices: readonly Point[];
  private readonly rings: readonly Ring[];
  private readonly sides: readonly boolean[];

  constructor(rings: readonly Ring[], box: BBox, anchor: Point) {
    const near = rings.filter(({ points }) => points.length >= 3 && overlap(boxOf(points), box));
    this.rings = near;
    this.sides = near.map((ring) => inside(ring, anchor));
    this.edges = near.flatMap(({ points }) =>
      points.map((b, index): Part => ({ a: points.at(index - 1) ?? b, b })).filter(({ a, b }) => overlap(boxOf([a, b]), box)),
    );
    this.vertices = this.edges.map(({ b }) => b);
  }

  get empty(): boolean {
    return this.rings.length === 0;
  }

  /** Whether p is on the side of every ring that the anchor is on. */
  keepsSides(p: Point): boolean {
    return this.rings.every((ring, index) => inside(ring, p) === this.sides[index]);
  }

  private onEdge(p: Point): boolean {
    return this.edges.some((edge) => distance(p, nearestOn(edge, p)) < EPS);
  }

  /**
   * Whether the segment pq crosses no ring: it may touch a ring and run along it, but not pass to its other side.
   * The segment is cut where it meets a vertex, and each piece must keep to the sides of the anchor or lie on a ring.
   */
  free(p: Point, q: Point): boolean {
    const cuts = [0, 1];
    for (const { a, b } of this.edges) {
      if (orient(p, q, a) * orient(p, q, b) < 0 && orient(a, b, p) * orient(a, b, q) < 0) return false;
      if (orient(p, q, b) === 0) {
        const t = dot(p, q, b) / sqDist(p, q);
        if (t > 0 && t < 1) cuts.push(t);
      }
    }
    cuts.sort((x, y) => x - y);
    const segment = { a: p, b: q };
    for (let index = 1; index < cuts.length; index++) {
      const from = cuts[index - 1] ?? 0;
      const to = cuts[index] ?? 1;
      if (to === from) continue;
      const middle = lerp(segment, (from + to) / 2);
      if (!this.onEdge(middle) && !this.keepsSides(middle)) return false;
    }
    return true;
  }
}

/**
 * The length of the shortest free straight path from a part of one skeleton to a part of the other, which is
 * one where the two parts come closest, or Infinity. Two parallel segments come closest along a whole stretch, so
 * the stretch is sampled where a vertex can start or stop to block it.
 */
function straightBetween(from: Part, to: Part, barriers: Barriers): number {
  const candidates: [Point, Point][] = [
    [from.a, nearestOn(to, from.a)],
    [from.b, nearestOn(to, from.b)],
    [nearestOn(from, to.a), to.a],
    [nearestOn(from, to.b), to.b],
  ];
  const lengths = candidates.map(([p, q]) => distance(p, q));
  const shortest = Math.min(...lengths);
  for (const [index, [p, q]] of candidates.entries()) {
    if (lengths[index] === shortest && barriers.free(p, q)) return shortest;
  }
  // Otherwise only two parallel segments may have a free pair as close as the nearest.
  const sqFrom = sqDist(from.a, from.b);
  if (sqFrom === 0 || sqDist(to.a, to.b) === 0 || cross(from.a, from.b, { x: from.a.x + to.b.x - to.a.x, y: from.a.y + to.b.y - to.a.y }) !== 0) {
    return Infinity;
  }
  // Parallel segments: the stretch of `from` that faces `to`.
  const facing = [dot(from.a, from.b, to.a) / sqFrom, dot(from.a, from.b, to.b) / sqFrom];
  const start = Math.max(0, Math.min(...facing));
  const end = Math.min(1, Math.max(...facing));
  if (!(end > start)) return Infinity;
  const ts = [start, end, ...barriers.vertices.map((v) => dot(from.a, from.b, v) / sqFrom).filter((t) => t > start && t < end)].sort((x, y) => x - y);
  const samples = ts.flatMap((t, index) => [t, (t + (ts[index + 1] ?? t)) / 2]);
  for (const t of samples) {
    const p = lerp(from, t);
    const q = nearestOn(to, p);
    if (barriers.free(p, q)) return distance(p, q);
  }
  return Infinity;
}

/** The shortest free straight path from the skeleton to p, or Infinity: 0 if the skeleton covers p. */
function straightTo(parts: readonly Part[], skeleton: Skeleton, p: Point, barriers: Barriers): number {
  if (pointSkeletonDistance(p, skeleton) === 0) return 0;
  let best = Infinity;
  for (const part of parts) {
    const q = nearestOn(part, p);
    const length = distance(p, q);
    if (length < best && barriers.free(q, p)) best = length;
  }
  return best;
}

/**
 * The creepage distance between two copper shapes: the length of the shortest path over the board surface from one
 * to the other that crosses none of the `barriers`, such as the outline and the rings of a milled slot. A path may
 * touch a barrier and run along it. It is `gap(a, b)` when the straight path is free, and Infinity when a barrier
 * separates the shapes. Exact, within float error, when it is below `maxDistance`; otherwise at least `maxDistance`.
 *
 * The shortest path bends only at barrier vertices, so this is an A* search on the visibility graph of the
 * vertices near the two shapes. The copper must not overlap a barrier, and a region must not lie on a barrier.
 */
export function surfaceDistance(a: Shape, b: Shape, barriers: readonly Ring[], maxDistance: number): number {
  const direct = skeletonDistance(a.skeleton, b.skeleton);
  const radii = a.radius + b.radius;
  const limit = maxDistance + radii;
  if (direct <= 0 || direct >= limit) return gap(a, b);
  const anchorA = anchorOf(a.skeleton);
  const anchorB = anchorOf(b.skeleton);
  if (anchorA === undefined || anchorB === undefined) return gap(a, b);

  // A path shorter than the limit stays within the limit of both skeletons.
  const boxA = bbox({ skeleton: a.skeleton, radius: limit });
  const boxB = bbox({ skeleton: b.skeleton, radius: limit });
  const box = { minX: Math.max(boxA.minX, boxB.minX), minY: Math.max(boxA.minY, boxB.minY), maxX: Math.min(boxA.maxX, boxB.maxX), maxY: Math.min(boxA.maxY, boxB.maxY) };
  const near = new Barriers(barriers, box, anchorA);
  if (near.empty) return gap(a, b);
  if (!near.keepsSides(anchorB)) return Infinity;

  const partsA = partsOf(a.skeleton);
  const partsB = partsOf(b.skeleton);
  let best = Infinity;
  for (const from of partsA) for (const to of partsB) best = Math.min(best, straightBetween(from, to, near));
  // A free straight path between the nearest points: the gap, which the float residue of `straightBetween` must not change.
  if (best - direct < EPS) return gap(a, b);

  // Only a vertex through which some path is shorter than the limit can be on the shortest path. The straight
  // distance to b never overestimates the rest of a path and grows by at most the length of a step, so taking the
  // vertex of the smallest bound first settles each vertex once, and no path left is shorter once that bound is not.
  const lowerToB = (v: Point): number => pointSkeletonDistance(v, b.skeleton);
  const nodes = near.vertices.filter((v) => pointSkeletonDistance(v, a.skeleton) + lowerToB(v) < limit);
  const lower = nodes.map(lowerToB);
  const reached = nodes.map((v) => straightTo(partsA, a.skeleton, v, near));
  const done = nodes.map(() => false);
  for (;;) {
    let next = -1;
    let bound = Infinity;
    nodes.forEach((_, index) => {
      const through = (reached[index] ?? Infinity) + (lower[index] ?? Infinity);
      if (!done[index] && through < bound) [next, bound] = [index, through];
    });
    const node = nodes[next];
    if (node === undefined || bound >= Math.min(best, limit)) break;
    const length = reached[next] ?? Infinity;
    done[next] = true;
    best = Math.min(best, length + straightTo(partsB, b.skeleton, node, near));
    nodes.forEach((other, index) => {
      const via = length + distance(node, other);
      if (done[index] || via >= (reached[index] ?? Infinity) || via + (lower[index] ?? Infinity) >= Math.min(best, limit)) return;
      if (near.free(node, other)) reached[index] = via;
    });
  }
  return best - radii;
}
