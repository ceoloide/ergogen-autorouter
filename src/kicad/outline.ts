import type { Diagnostic } from '../dsn/diagnostics.js';
import { pointSkeletonDistance } from '../geom/distance.js';
import { type Point, cross } from '../geom/point.js';
import type { FinePoint } from '../geom/transform.js';
import { type Rotation, rotationFromDecimalDegrees } from '../geom/trig.js';
import { decimalToFine, roundHalfEven } from '../geom/units.js';
import type { KicadAt, KicadGraphic, KicadPcb, KicadPt, KicadXY } from './document.js';

/** One unit is 100 nm, so a millimetre is 10,000 units. */
export const UNITS_PER_MM = 10_000;

/** The largest distance in units between a flattened arc and its chords: 0.9 µm, so that snapping keeps it within 1 µm. */
export const CHORD_TOLERANCE = 9;

/** An arc whose mid point is at most this far from the segment between its ends, in units, is that segment. */
const FLAT_ARC = 10;

/**
 * The widest gap between two ends of Edge.Cuts lines, arcs or curves that still joins them, in units: 10 µm. KiCad
 * writes the ends of an outline drawn in another tool a few µm apart; a wider gap leaves the outline open.
 */
export const OUTLINE_GAP = 100;

/** Halvings of a Bézier curve at most, so that a curve with an unbounded coordinate still ends. */
const MAX_BEZIER_DEPTH = 32;

const sub = (a: FinePoint, b: FinePoint): FinePoint => ({ x: a.x - b.x, y: a.y - b.y });
const length = ({ x, y }: FinePoint): number => Math.sqrt(x * x + y * y);

/** The point at distance `radius` from `center` in the direction of `towards`. */
function onCircle(center: FinePoint, radius: number, towards: FinePoint): FinePoint {
  const scale = radius / length(towards);
  return { x: center.x + towards.x * scale, y: center.y + towards.y * scale };
}

/** The mid point of the shorter arc from `a` to `b` around `center`, which must be less than half the circle. */
function minorMidpoint(center: FinePoint, radius: number, a: FinePoint, b: FinePoint): FinePoint {
  return onCircle(center, radius, { x: (a.x + b.x) / 2 - center.x, y: (a.y + b.y) / 2 - center.y });
}

/** The mid point of the arc from `a` to `b` around `center` that lies on the side of the chord where `side` is. */
function sideMidpoint(center: FinePoint, radius: number, a: FinePoint, b: FinePoint, side: FinePoint): FinePoint {
  let towards = { x: (a.x + b.x) / 2 - center.x, y: (a.y + b.y) / 2 - center.y };
  // A half circle: the chord passes through the centre, so its normal is the way.
  if (length(towards) <= 1e-9 * radius) towards = { x: a.y - b.y, y: b.x - a.x };
  const mid = onCircle(center, radius, towards);
  return Math.sign(cross(a, b, mid)) === Math.sign(cross(a, b, side)) ? mid : onCircle(center, radius, { x: -towards.x, y: -towards.y });
}

/**
 * The vertices of the arc from `start` to `end` around `center`, both ends included, such that no chord is more than
 * `tolerance` units from the arc. The arc is the one on the side of the chord where `side` is; without `side`, it is the
 * shorter one, which must then be less than half the circle. Only `sqrt` is used: every piece is halved at its mid point
 * until the pieces are short enough, so they all span the same angle.
 */
export function flattenArc(center: FinePoint, start: FinePoint, end: FinePoint, tolerance: number, side?: FinePoint): FinePoint[] {
  const radius = length(sub(start, center));
  const mid = side === undefined ? minorMidpoint(center, radius, start, end) : sideMidpoint(center, radius, start, end, side);
  // Each half of an arc is less than half the circle.
  let points = [start, mid, end];
  const sagitta = (a: FinePoint, b: FinePoint): number => {
    const half = length(sub(a, b)) / 2;
    return radius - Math.sqrt(Math.max(0, radius * radius - half * half));
  };
  while (sagitta(start, points[1] ?? end) > tolerance) {
    points = points.flatMap((point, index) => {
      const next = points[index + 1];
      return next === undefined ? [point] : [point, minorMidpoint(center, radius, point, next)];
    });
  }
  return points;
}

/** The centre of the circle through three points, or null if they are collinear. */
export function circumcenter(a: FinePoint, b: FinePoint, c: FinePoint): FinePoint | null {
  const u = sub(b, a);
  const v = sub(c, a);
  const d = 2 * (u.x * v.y - u.y * v.x);
  if (d === 0) return null;
  const uu = u.x * u.x + u.y * u.y;
  const vv = v.x * v.x + v.y * v.y;
  return { x: a.x + (v.y * uu - u.y * vv) / d, y: a.y + (u.x * vv - v.x * uu) / d };
}

/** The vertices of an arc through three points, both ends included: just its ends if it is within 1 µm of flat. */
export function arcThrough(start: FinePoint, mid: FinePoint, end: FinePoint, tolerance: number): FinePoint[] {
  const center = circumcenter(start, mid, end);
  const flat = pointSkeletonDistance(mid, { kind: 'segment', a: start, b: end }) <= FLAT_ARC;
  return center === null || flat ? [start, end] : flattenArc(center, start, end, tolerance, mid);
}

/** The vertices of a full circle, starting at `start`, without the closing one: just `start` if the circle has no radius. */
export function circlePoints(center: FinePoint, start: FinePoint, tolerance: number): FinePoint[] {
  const { x, y } = sub(start, center);
  if (x === 0 && y === 0) return [start];
  const quarter = [start, { x: center.x - y, y: center.y + x }, { x: center.x - x, y: center.y - y }, { x: center.x + y, y: center.y - x }];
  return quarter.flatMap((from, index) => flattenArc(center, from, quarter[(index + 1) % 4] ?? start, tolerance).slice(0, -1));
}

/**
 * The vertices of the cubic Bézier curve with these control points, both ends included, such that no chord is more
 * than `tolerance` units from the curve. A piece of the curve lies within the hull of its control points, so it is
 * halved at its mid point until both inner control points of each piece are that close to its chord.
 */
export function bezierPoints(controls: readonly [FinePoint, FinePoint, FinePoint, FinePoint], tolerance: number): FinePoint[] {
  const points = [controls[0]];
  const mid = (a: FinePoint, b: FinePoint): FinePoint => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const flatten = (p0: FinePoint, p1: FinePoint, p2: FinePoint, p3: FinePoint, depth: number): void => {
    const chord = { kind: 'segment', a: p0, b: p3 } as const;
    if (depth === MAX_BEZIER_DEPTH || (pointSkeletonDistance(p1, chord) <= tolerance && pointSkeletonDistance(p2, chord) <= tolerance)) {
      points.push(p3);
      return;
    }
    const p01 = mid(p0, p1);
    const p12 = mid(p1, p2);
    const p23 = mid(p2, p3);
    const p012 = mid(p01, p12);
    const p123 = mid(p12, p23);
    const middle = mid(p012, p123);
    flatten(p0, p01, p012, middle, depth + 1);
    flatten(middle, p123, p23, p3, depth + 1);
  };
  flatten(...controls, 0);
  return points;
}

/** Maps a point in millimetres as written, y down, to units with y up, through a footprint's placement if there is one. */
export type ToBoard = (point: KicadXY) => FinePoint;

export function boardTransform(at?: KicadAt): ToBoard {
  const fine = (text: string): number => decimalToFine(text, UNITS_PER_MM);
  if (at === undefined) return ({ x, y }) => ({ x: fine(x), y: -fine(y) });
  const origin = { x: fine(at.x), y: -fine(at.y) };
  const { cos, sin }: Rotation = rotationFromDecimalDegrees(at.angle ?? '0');
  return ({ x, y }) => {
    const local = { x: fine(x), y: -fine(y) };
    return { x: origin.x + cos * local.x - sin * local.y, y: origin.y + sin * local.x + cos * local.y };
  };
}

/** The vertices of a `(pts …)`, each arc flattened. A vertex may repeat the one before it. */
export function ptsPoints(points: readonly KicadPt[], toBoard: ToBoard, tolerance: number): FinePoint[] {
  return points.flatMap((pt) => (pt.kind === 'xy' ? [toBoard(pt)] : arcThrough(toBoard(pt.start), toBoard(pt.mid), toBoard(pt.end), tolerance)));
}

const snap = ({ x, y }: FinePoint): Point => ({ x: roundHalfEven(x), y: roundHalfEven(y) });
const same = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y;
const keyOf = ({ x, y }: Point): string => `${x},${y}`;

/** The points without consecutive repeats, the last against the first too if `closed`. */
function distinct(points: readonly Point[], closed: boolean): Point[] {
  const kept = points.filter((point, index) => index === 0 || !same(point, points[index - 1] ?? point));
  while (closed && kept.length > 1 && same(kept[0] ?? { x: 0, y: 0 }, kept.at(-1) ?? { x: 1, y: 1 })) kept.pop();
  return kept;
}

/** Twice the signed area of a ring, positive when it runs counter-clockwise. */
function doubleArea(ring: readonly Point[]): number {
  let sum = 0;
  ring.forEach((a, index) => {
    const b = ring[(index + 1) % ring.length] ?? a;
    sum += a.x * b.y - b.x * a.y;
  });
  return sum;
}

/** Where `p` is relative to the ring, exactly: all numbers are integers. */
function locate(p: Point, ring: readonly Point[]): 'inside' | 'on' | 'outside' {
  let inside = false;
  for (let index = 0; index < ring.length; index++) {
    const a = ring[index] ?? p;
    const b = ring[(index + 1) % ring.length] ?? p;
    if (cross(a, b, p) === 0 && Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y)) {
      return 'on';
    }
    if ((a.y > p.y) !== (b.y > p.y) && (cross(a, b, p) > 0) === (b.y > a.y)) inside = !inside;
  }
  return inside ? 'inside' : 'outside';
}

/** Rings of the board and cutouts in it, on the unit grid, y up, without repeated closing points. */
export interface BoardOutline {
  readonly rings: readonly (readonly Point[])[];
  readonly cutouts: readonly (readonly Point[])[];
  readonly diagnostics: readonly Diagnostic[];
}

interface Graphic {
  readonly graphic: KicadGraphic;
  readonly toBoard: ToBoard;
  /** Where it is, for messages. */
  readonly where: string;
}

/**
 * The outline that the Edge.Cuts graphics of the board and of its footprints draw. Closed graphics are loops; lines,
 * arcs and Bézier curves chain into loops by equal ends after snapping, and two ends that would each be open join at
 * their mid point if they are at most `OUTLINE_GAP` apart, with a warning. A loop inside no other is a ring of the
 * boundary; a loop inside a ring and in no other loop is a cutout of its own. Without any graphic there is no outline
 * and one warning.
 */
export function boardOutline(pcb: KicadPcb): BoardOutline {
  const graphics: Graphic[] = [
    ...pcb.edgeCuts.map((graphic) => ({ graphic, toBoard: boardTransform(), where: `gr_${graphic.kind}` })),
    ...pcb.footprints.flatMap(({ ref, at, edgeCuts }) => {
      const toBoard = boardTransform(at);
      return edgeCuts.map((graphic) => ({ graphic, toBoard, where: `fp_${graphic.kind} of "${ref}"` }));
    }),
  ];
  const diagnostics: Diagnostic[] = [];
  const error = (code: string, where: string, message: string): void => {
    diagnostics.push({ severity: 'error', code, message: `${where}: ${message}`, path: 'kicad_pcb/Edge.Cuts' });
  };

  const loops: Point[][] = [];
  const pieces: Point[][] = [];
  const addLoop = (loop: Point[], where: string): void => {
    if (loop.length < 3 || doubleArea(loop) === 0) error('kicad-outline-unsupported', where, 'it encloses no area');
    else loops.push(loop);
  };
  for (const { graphic, toBoard, where } of graphics) {
    const closed = (points: readonly FinePoint[]): void => addLoop(distinct(points.map(snap), true), where);
    switch (graphic.kind) {
      case 'line':
      case 'arc': {
        const start = toBoard(graphic.start);
        const end = toBoard(graphic.end);
        if (same(snap(start), snap(end))) break; // It has no length.
        const points = graphic.kind === 'line' ? [start, end] : arcThrough(start, toBoard(graphic.mid), end, CHORD_TOLERANCE);
        pieces.push(distinct(points.map(snap), false));
        break;
      }
      case 'rect': {
        const { start, end } = graphic;
        closed([start, { x: end.x, y: start.y }, end, { x: start.x, y: end.y }].map(toBoard));
        break;
      }
      case 'circle':
        closed(circlePoints(toBoard(graphic.center), toBoard(graphic.end), CHORD_TOLERANCE));
        break;
      case 'poly':
        closed(ptsPoints(graphic.points, toBoard, CHORD_TOLERANCE));
        break;
      case 'curve': {
        const [p0, p1, p2, p3, ...more] = graphic.points.map(toBoard);
        if (p0 === undefined || p1 === undefined || p2 === undefined || p3 === undefined || more.length > 0) {
          error('kicad-outline-unsupported', where, `a Bézier curve needs 4 points, not ${graphic.points.length}`);
          break;
        }
        const points = distinct(bezierPoints([p0, p1, p2, p3], CHORD_TOLERANCE).map(snap), false);
        if (points.length < 2) break; // It has no length.
        if (same(points[0] ?? p0, points.at(-1) ?? p0)) closed(points);
        else pieces.push(points);
        break;
      }
    }
  }
  const gaps = closeGaps(pieces);
  if (gaps.length > 0) {
    diagnostics.push({
      severity: 'warning',
      code: 'kicad-outline-gap-closed',
      message: `${gaps.length} gaps of up to ${(Math.max(...gaps) / 10).toFixed(1)} µm between Edge.Cuts ends are closed`,
      path: 'kicad_pcb/Edge.Cuts',
    });
  }
  for (const loop of chain(pieces, (message) => error('kicad-outline-open', 'Edge.Cuts', message))) addLoop(loop, `the loop at ${describe(loop)}`);
  if (diagnostics.some(({ severity }) => severity === 'error')) return { rings: [], cutouts: [], diagnostics };
  if (loops.length === 0) {
    const warning: Diagnostic = { severity: 'warning', code: 'kicad-outline-missing', message: 'the board has no Edge.Cuts outline: it is exported without a boundary', path: 'kicad_pcb/Edge.Cuts' };
    return { rings: [], cutouts: [], diagnostics: [warning] };
  }
  return nest(loops, diagnostics);
}

/** An end of a piece: its first point or its last. */
interface End {
  readonly piece: number;
  readonly atStart: boolean;
}

/**
 * Moves the ends that no other end meets to the mid point of the nearest such end, if it is at most `OUTLINE_GAP` away
 * and it is the only one that near. Ends that meet are not moved, so that this only joins what would be open. Returns
 * the widths of the gaps it closed.
 */
function closeGaps(pieces: Point[][]): number[] {
  const endOf = ({ piece, atStart }: End): Point => (atStart ? pieces[piece]?.[0] : pieces[piece]?.at(-1)) ?? { x: 0, y: 0 };
  const meeting = new Map<string, number>();
  const all = pieces.flatMap((_, piece) => [true, false].map((atStart): End => ({ piece, atStart })));
  for (const end of all) meeting.set(keyOf(endOf(end)), (meeting.get(keyOf(endOf(end))) ?? 0) + 1);
  const open = all.filter((end) => meeting.get(keyOf(endOf(end))) === 1);

  // Open ends by cell of a grid as wide as the largest gap, so that only the cells around an end hold its partners.
  const cellOf = ({ x, y }: Point): [number, number] => [Math.floor(x / OUTLINE_GAP), Math.floor(y / OUTLINE_GAP)];
  const cells = new Map<string, number[]>();
  open.forEach((end, index) => {
    const key = cellOf(endOf(end)).join(',');
    cells.set(key, [...(cells.get(key) ?? []), index]);
  });
  const near = (index: number): number[] => {
    const at = endOf(open[index] ?? { piece: 0, atStart: true });
    const [cx, cy] = cellOf(at);
    return [-1, 0, 1].flatMap((dx) =>
      [-1, 0, 1].flatMap((dy) =>
        (cells.get(`${cx + dx},${cy + dy}`) ?? []).filter((other) => {
          const there = endOf(open[other] ?? { piece: 0, atStart: true });
          return other !== index && (there.x - at.x) ** 2 + (there.y - at.y) ** 2 <= OUTLINE_GAP ** 2;
        }),
      ),
    );
  };

  const gaps: number[] = [];
  const moves: { end: End; to: Point }[] = [];
  open.forEach((end, index) => {
    const [partner, ...more] = near(index);
    // Each pair is joined once, by its first end, and only if neither end has another end that near.
    if (partner === undefined || more.length > 0 || partner < index || near(partner).length !== 1) return;
    const a = endOf(end);
    const b = endOf(open[partner] ?? end);
    const to = { x: roundHalfEven((a.x + b.x) / 2), y: roundHalfEven((a.y + b.y) / 2) };
    gaps.push(Math.sqrt((b.x - a.x) ** 2 + (b.y - a.y) ** 2));
    moves.push({ end, to }, { end: open[partner] ?? end, to });
  });
  for (const { end: { piece, atStart }, to } of moves) {
    const points = pieces[piece] ?? [];
    points[atStart ? 0 : points.length - 1] = to;
  }
  pieces.forEach((points, index) => {
    pieces[index] = distinct(points, false);
  });
  return gaps;
}

/** Joins open pieces into loops at equal ends. Every end must meet exactly one other end. */
function chain(pieces: readonly Point[][], report: (message: string) => void): Point[][] {
  const ends = new Map<string, End[]>();
  pieces.forEach((piece, index) => {
    for (const atStart of [true, false]) {
      const key = keyOf((atStart ? piece[0] : piece.at(-1)) ?? { x: 0, y: 0 });
      ends.set(key, [...(ends.get(key) ?? []), { piece: index, atStart }]);
    }
  });
  const open = [...ends].filter(([, at]) => at.length !== 2);
  for (const [key, at] of open) {
    const [x = '', y = ''] = key.split(',');
    const where = `(${Number(x) / UNITS_PER_MM} mm, ${-Number(y) / UNITS_PER_MM} mm)`;
    report(at.length === 1 ? `the outline is open at ${where}` : `${at.length} outline ends meet at ${where}`);
  }
  if (open.length > 0) return [];

  // Each end meets exactly one other, so a walk from any piece comes back to it.
  const used = new Set<number>();
  const loops: Point[][] = [];
  pieces.forEach((_, start) => {
    if (used.has(start)) return;
    const loop: Point[] = [];
    let piece = start;
    let forward = true;
    for (;;) {
      used.add(piece);
      const own = pieces[piece] ?? [];
      const points: Point[] = forward ? own : [...own].reverse();
      loop.push(...points.slice(0, -1));
      const at: readonly End[] = ends.get(keyOf(points.at(-1) ?? { x: 0, y: 0 })) ?? [];
      // The end where the walk is now is the start of the piece if it runs backwards.
      const next = at.find((end) => end.piece !== piece || end.atStart === forward);
      if (next === undefined || next.piece === start) break;
      piece = next.piece;
      forward = next.atStart;
    }
    loops.push(distinct(loop, true));
  });
  return loops;
}

/** Sorts loops into rings and cutouts by containment. */
function nest(loops: readonly Point[][], diagnostics: Diagnostic[]): BoardOutline {
  const area = loops.map((loop) => Math.abs(doubleArea(loop)));
  const inside = (a: number, b: number): boolean =>
    (area[a] ?? 0) < (area[b] ?? 0) && (loops[a] ?? []).every((point) => locate(point, loops[b] ?? []) !== 'outside');
  const parents = loops.map((_, a) => loops.flatMap((_, b) => (a !== b && inside(a, b) ? [b] : [])));
  const isRing = (index: number): boolean => parents[index]?.length === 0;
  const error = (message: string): void => {
    diagnostics.push({ severity: 'error', code: 'kicad-outline-unsupported', message, path: 'kicad_pcb/Edge.Cuts' });
  };

  const rings = loops.flatMap((loop, index) => (isRing(index) ? [loop] : []));
  const cutouts = loops.flatMap((loop, index) => {
    const [parent, ...more] = parents[index] ?? [];
    if (parent === undefined) return [];
    if (more.length > 0 || !isRing(parent)) {
      error(`the outline loop at ${describe(loop)} is inside a cutout`);
      return [];
    }
    return [loop];
  });
  rings.forEach((ring, index) => {
    const other = rings.findIndex((candidate, at) => at !== index && ring.some((point) => locate(point, candidate) === 'inside'));
    // A pair is reported once, by the first ring of it with a vertex inside the other.
    const reported = other >= 0 && other < index && (rings[other] ?? []).some((point) => locate(point, ring) === 'inside');
    if (other >= 0 && !reported) error(`the outline loops at ${describe(ring)} and ${describe(rings[other] ?? [])} overlap`);
  });
  return diagnostics.some(({ severity }) => severity === 'error') ? { rings: [], cutouts: [], diagnostics } : { rings, cutouts, diagnostics };
}

function describe(loop: readonly Point[]): string {
  const [first] = loop;
  return first === undefined ? '?' : `(${first.x / UNITS_PER_MM} mm, ${-first.y / UNITS_PER_MM} mm)`;
}
