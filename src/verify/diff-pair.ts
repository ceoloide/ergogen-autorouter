import { gap } from '../geom/distance.js';
import { type Point, cross, dot, sqDist } from '../geom/point.js';
import { GUARD, atLeast } from '../geom/units.js';
import type { Board, NetId, Wire, Wiring } from '../model/board.js';
import type { ResolvedDiffPair, Rules } from '../model/rules.js';
import { type CopperIndex, type CopperItem, closestShortfalls, isShort } from './clearance.js';
import { type LengthMeter, toUm } from './length.js';
import type { ConstraintIssue, Violation } from './report.js';

/**
 * Every pair of wires of the two nets of a differential pair that come closer than its gap: one violation per pair of
 * wires and layer, where they are closest. A short is not one, as it is reported as such. Nothing to do without a pair.
 */
export function diffPairGapViolations(items: readonly CopperItem[], copper: CopperIndex, rules: Rules): Violation[] {
  if (rules.diffPairs.length === 0) return [];
  const pairOf = new Map<NetId, ResolvedDiffPair>();
  for (const pair of rules.diffPairs) {
    pairOf.set(pair.positive, pair);
    pairOf.set(pair.negative, pair);
  }
  const reach = Math.max(...rules.diffPairs.map(({ gap: pairGap }) => pairGap));
  return closestShortfalls(items, copper, reach, (item, other, _, a, b) => {
    if (item.ref.kind !== 'wire' || other.ref.kind !== 'wire' || item.ref.net === null || other.ref.net === null) return undefined;
    const pair = pairOf.get(item.ref.net);
    if (pair === undefined || pairOf.get(other.ref.net) !== pair) return undefined;
    const distance = gap(a, b);
    return isShort(distance) || atLeast(distance, pair.gap) ? undefined : { kind: 'diff-pair-gap', gap: distance, required: pair.gap };
  });
}

/**
 * The skew and uncoupled-length bounds of the differential pairs that the routing misses. A pair whose nets are not
 * both connected is not measured. The skew is the difference of the lengths of the nets; the uncoupled length, that of
 * the net with more wire away from its partner.
 */
export function diffPairConstraints(board: Board, routed: Wiring, rules: Rules, meter: LengthMeter): ConstraintIssue[] {
  return rules.diffPairs.flatMap(({ name, positive, negative, gap: pairGap, maxSkew, maxUncoupledLength }): ConstraintIssue[] => {
    const lengthP = meter.of(positive);
    const lengthN = meter.of(negative);
    if (lengthP === null || lengthN === null) return [];
    const nets = [positive, negative];
    const group = name === null ? {} : { group: name };
    const issues: ConstraintIssue[] = [];
    const skew = Math.abs(lengthP - lengthN);
    if (maxSkew !== null && !atLeast(maxSkew, skew)) {
      issues.push({ kind: 'diff-pair-skew', nets, actualUm: toUm(skew), targetUm: toUm(maxSkew), ...group });
    }
    if (maxUncoupledLength !== null) {
      const wires = [...board.wiring.wires, ...routed.wires];
      const of = (net: NetId): Wire[] => wires.filter((wire) => wire.net === net);
      const uncoupled = Math.max(uncoupledLength(of(positive), of(negative), pairGap), uncoupledLength(of(negative), of(positive), pairGap));
      if (!atLeast(maxUncoupledLength, uncoupled)) {
        issues.push({ kind: 'diff-pair-uncoupled', nets, actualUm: toUm(uncoupled), targetUm: toUm(maxUncoupledLength), ...group });
      }
    }
    return issues;
  });
}

/**
 * The length of the centre lines of `wires` whose copper is more than the gap from all copper of `partners` on the same
 * layer. The guard band of the router is allowed on top of the gap, as it covers the snapping of its offset wires.
 */
function uncoupledLength(wires: readonly Wire[], partners: readonly Wire[], pairGap: number): number {
  let total = 0;
  for (const { layer, width, points } of wires) {
    const others = partners.filter((partner) => partner.layer === layer);
    points.slice(1).forEach((b, index) => {
      const a = points[index] ?? b;
      const intervals = others.flatMap((other) =>
        other.points.slice(1).flatMap((d, at) => {
          const c = other.points[at] ?? d;
          const found = withinReach(a, b, c, d, pairGap + GUARD + (width + other.width) / 2);
          return found === null ? [] : [found];
        }),
      );
      total += (1 - coveredLength(intervals)) * Math.sqrt(sqDist(a, b));
    });
  }
  return total;
}

/** The total length of the union of intervals within [0, 1]. */
function coveredLength(intervals: readonly (readonly [number, number])[]): number {
  let covered = 0;
  let end = 0;
  for (const [from, to] of [...intervals].sort((x, y) => x[0] - y[0])) {
    covered += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return covered;
}

/** The u in which `low <= c0 + c1 * u <= high`, as an interval: null if none. */
function linearWithin(c0: number, c1: number, low: number, high: number): readonly [number, number] | null {
  if (c1 === 0) return c0 >= low && c0 <= high ? [-Infinity, Infinity] : null;
  const u1 = (low - c0) / c1;
  const u2 = (high - c0) / c1;
  return [Math.min(u1, u2), Math.max(u1, u2)];
}

/** The u at which a + u (b - a) is within `radius` of `center`: null if none. */
function diskWithin(a: Point, b: Point, center: Point, radius: number): readonly [number, number] | null {
  const qa = sqDist(a, b);
  const qb = -2 * dot(a, b, center);
  const qc = sqDist(a, center) - radius * radius;
  const discriminant = qb * qb - 4 * qa * qc;
  if (discriminant < 0) return null;
  const root = Math.sqrt(discriminant);
  return [(-qb - root) / (2 * qa), (-qb + root) / (2 * qa)];
}

const intersect = (x: readonly [number, number] | null, y: readonly [number, number] | null): readonly [number, number] | null => {
  if (x === null || y === null) return null;
  const from = Math.max(x[0], y[0]);
  const to = Math.min(x[1], y[1]);
  return from <= to ? [from, to] : null;
};

/**
 * Where along the segment ab, from 0 at `a` to 1 at `b`, the centre line is within `reach` of the segment cd: the
 * points of ab in the capsule of cd, which is convex, so they are one interval. Null if none, or if ab is a point.
 */
function withinReach(a: Point, b: Point, c: Point, d: Point, reach: number): readonly [number, number] | null {
  if (sqDist(a, b) === 0) return null;
  const parts = [diskWithin(a, b, c, reach), diskWithin(a, b, d, reach)];
  const sqLength = sqDist(c, d);
  if (sqLength > 0) {
    // The band beside cd: a projection onto cd within it and a distance from its line within reach. Both are linear in u.
    const delta = { x: b.x - a.x, y: b.y - a.y };
    const e = { x: d.x - c.x, y: d.y - c.y };
    const alongCd = linearWithin(dot(c, d, a), delta.x * e.x + delta.y * e.y, 0, sqLength);
    const side = Math.sqrt(sqLength) * reach;
    const offCd = linearWithin(cross(c, d, a), e.x * delta.y - e.y * delta.x, -side, side);
    parts.push(intersect(alongCd, offCd));
  }
  const found = parts.filter((part) => part !== null);
  if (found.length === 0) return null;
  const from = Math.max(0, Math.min(...found.map(([low]) => low)));
  const to = Math.min(1, Math.max(...found.map(([, high]) => high)));
  return from <= to ? [from, to] : null;
}
