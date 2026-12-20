import type { FinePoint } from '../geom/transform.js';
import { decimalToFine } from '../geom/units.js';
import type { Dec, KicadGraphic, KicadPad, KicadXY } from './document.js';
import { CHORD_TOLERANCE, UNITS_PER_MM, arcThrough, bezierPoints, circlePoints, flattenArc, ptsPoints } from './outline.js';

// Pad geometry is in the pad's own frame: units, x right and y down as in the file, not rotated and not snapped.

export type PadCopper =
  | { readonly kind: 'circle'; readonly center: FinePoint; readonly diameter: number }
  | { readonly kind: 'capsule'; readonly a: FinePoint; readonly b: FinePoint; readonly width: number }
  | { readonly kind: 'polygon'; readonly points: readonly FinePoint[] };

/** An unplated hole, as circles that cover it. */
export interface PadHole {
  readonly center: FinePoint;
  readonly diameter: number;
}

/** How a pad is exported, or why it cannot be. */
export type PadExport =
  /** It has no copper and no hole, such as a paste-only pad. */
  | { readonly kind: 'none' }
  | { readonly kind: 'hole'; readonly circles: readonly PadHole[] }
  /**
   * `curved` if some of the copper is round: a circle, an oval, a rounded corner or an arc. `holes` covers the drill of
   * an unplated pad whose copper reaches beyond it, which KiCad drills through the copper; none for a plated pad.
   */
  | { readonly kind: 'copper'; readonly shapes: readonly PadCopper[]; readonly curved: boolean; readonly holes: readonly PadHole[] }
  | { readonly kind: 'unsupported'; readonly reason: string };

/** The copper of a pad's shape, before its drill is known. */
type ShapeCopper = { readonly kind: 'copper'; readonly shapes: readonly PadCopper[]; readonly curved: boolean } | { readonly kind: 'unsupported'; readonly reason: string };

/** How much a circle may reach beyond the slot that a row of them covers, in units: 5 µm, half the bench tolerance. */
const SLOT_EXCESS = 50;

const fine = (text: Dec): number => decimalToFine(text, UNITS_PER_MM);
const ORIGIN: FinePoint = { x: 0, y: 0 };

/**
 * The copper of a pad, or its hole if it is an unplated pad whose copper lies within the hole (B18): it has no copper
 * layer, or it is a circle or an oval no larger than its drill either way. An unplated pad whose copper reaches beyond
 * its drill is its copper and its hole. Plated drills are not exported. The copper is moved by the drill's offset,
 * which KiCad writes as that of the pad's shape from the pad's position, where the hole stays.
 */
export function exportPad(pad: KicadPad): PadExport {
  const drillOffset = pad.drill?.offset;
  const centered = drillOffset === undefined || (fine(drillOffset.x) === 0 && fine(drillOffset.y) === 0);
  let holes: readonly PadHole[] = [];
  if (pad.type === 'np_thru_hole') {
    const { drill } = pad;
    // `(drill (offset x y))` alone has no hole.
    if (drill === undefined || fine(drill.width) <= 0) return { kind: 'unsupported', reason: 'an unplated pad without a drill' };
    const drillWidth = fine(drill.width);
    const drillHeight = fine(drill.height ?? drill.width);
    holes = holeCircles(ORIGIN, drillWidth, drill.oval ? drillHeight : drillWidth);
    const isRound = pad.shape === 'circle' || pad.shape === 'oval';
    const withinHole = pad.copper.length === 0 || (centered && isRound && fine(pad.size.x) <= drillWidth && fine(pad.size.y) <= drillHeight);
    if (withinHole) return { kind: 'hole', circles: holes };
  }
  if (pad.copper.length === 0) return { kind: 'none' };
  const copper = padCopper(pad);
  if (copper.kind !== 'copper') return copper;
  if (centered) return { ...copper, holes };
  const by = { x: fine(drillOffset.x), y: fine(drillOffset.y) };
  return { ...copper, shapes: copper.shapes.map((shape) => moved(shape, by)), holes };
}

function moved(shape: PadCopper, by: FinePoint): PadCopper {
  const move = ({ x, y }: FinePoint): FinePoint => ({ x: x + by.x, y: y + by.y });
  switch (shape.kind) {
    case 'circle':
      return { ...shape, center: move(shape.center) };
    case 'capsule':
      return { ...shape, a: move(shape.a), b: move(shape.b) };
    case 'polygon':
      return { ...shape, points: shape.points.map(move) };
  }
}

/** Circles that cover the stadium of a slot and reach at most `SLOT_EXCESS` beyond it; one circle for a round hole. */
function holeCircles(center: FinePoint, width: number, height: number): PadHole[] {
  if (width === height) return [{ center, diameter: width }];
  const radius = Math.min(width, height) / 2;
  const spine = Math.abs(width - height);
  // Circles of radius r + e cover the stadium of radius r between centres up to 2·sqrt((r + e)² − r²) apart.
  const reach = radius + SLOT_EXCESS;
  const step = 2 * Math.sqrt(reach * reach - radius * radius);
  const gaps = Math.ceil(spine / step);
  const along = width > height ? { x: 1, y: 0 } : { x: 0, y: 1 };
  return Array.from({ length: gaps + 1 }, (_, index) => {
    const offset = -spine / 2 + (spine * index) / gaps;
    return { center: { x: center.x + along.x * offset, y: center.y + along.y * offset }, diameter: 2 * reach };
  });
}

function padCopper(pad: KicadPad): ShapeCopper {
  const width = fine(pad.size.x);
  const height = fine(pad.size.y);
  switch (pad.shape) {
    case 'circle':
      return { kind: 'copper', shapes: [{ kind: 'circle', center: ORIGIN, diameter: width }], curved: true };
    case 'oval':
      return { kind: 'copper', shapes: [oval(width, height)], curved: true };
    case 'rect':
      return { kind: 'copper', shapes: [rectangle(width, height)], curved: false };
    case 'trapezoid':
      if (pad.rectDelta !== undefined && (fine(pad.rectDelta.x) !== 0 || fine(pad.rectDelta.y) !== 0)) {
        return { kind: 'unsupported', reason: 'a trapezoid pad' };
      }
      return { kind: 'copper', shapes: [rectangle(width, height)], curved: false };
    case 'roundrect':
      return roundRect(pad, width, height);
    case 'custom':
      return custom(pad, width, height);
  }
}

function oval(width: number, height: number): PadCopper {
  if (width === height) return { kind: 'circle', center: ORIGIN, diameter: width };
  const half = Math.abs(width - height) / 2;
  const [a, b] = width > height ? [{ x: -half, y: 0 }, { x: half, y: 0 }] : [{ x: 0, y: -half }, { x: 0, y: half }];
  return { kind: 'capsule', a, b, width: Math.min(width, height) };
}

function rectangle(width: number, height: number): PadCopper {
  const x = width / 2;
  const y = height / 2;
  return { kind: 'polygon', points: [{ x: -x, y: -y }, { x, y: -y }, { x, y }, { x: -x, y }] };
}

/**
 * A rectangle whose corners are rounded by `roundrect_rratio` times its smaller side, except those that
 * `(chamfer …)` cuts by `chamfer_ratio` times that side.
 */
function roundRect(pad: KicadPad, width: number, height: number): ShapeCopper {
  const side = Math.min(width, height);
  // KiCad keeps both ratios at most 1/2.
  const ratio = (text: Dec | undefined): number => Math.min(0.5, Math.max(0, Number(text ?? '0')));
  const radius = side * ratio(pad.roundrectRatio);
  const cut = side * ratio(pad.chamferRatio);
  const chamfered = new Set(cut > 0 ? (pad.chamfer ?? []) : []);
  const x = width / 2;
  const y = height / 2;
  // Clockwise on the page, which is y down, starting at the top left.
  const corners = [
    { name: 'top_left', at: { x: -x, y: -y } },
    { name: 'top_right', at: { x, y: -y } },
    { name: 'bottom_right', at: { x, y } },
    { name: 'bottom_left', at: { x: -x, y } },
  ] as const;
  let curved = false;
  const points = corners.flatMap(({ name, at }, index) => {
    const toward = (other: FinePoint, distance: number): FinePoint => ({
      x: at.x + Math.sign(other.x - at.x) * distance,
      y: at.y + Math.sign(other.y - at.y) * distance,
    });
    const before = corners[(index + 3) % 4]?.at ?? at;
    const after = corners[(index + 1) % 4]?.at ?? at;
    if (chamfered.has(name)) return [toward(before, cut), toward(after, cut)];
    if (radius <= 0) return [at];
    curved = true;
    const start = toward(before, radius);
    const end = toward(after, radius);
    const center = { x: start.x + end.x - at.x, y: start.y + end.y - at.y };
    return flattenArc(center, start, end, CHORD_TOLERANCE);
  });
  return { kind: 'copper', shapes: [{ kind: 'polygon', points: withoutRepeats(points) }], curved };
}

/**
 * The anchor of a custom pad and the copper of each of its primitives: a polygon, rectangle or circle filled, outlined
 * by its stroke, or both; a line, arc or Bézier curve by its stroke.
 */
function custom(pad: KicadPad, width: number, height: number): ShapeCopper {
  const anchor: PadCopper = pad.anchor === 'rect' ? rectangle(width, height) : { kind: 'circle', center: ORIGIN, diameter: width };
  const shapes: PadCopper[] = [anchor];
  let curved = anchor.kind === 'circle';
  for (const primitive of pad.primitives) {
    const copper = primitiveCopper(primitive);
    if (typeof copper === 'string') return { kind: 'unsupported', reason: `a custom pad with ${copper}` };
    shapes.push(...copper.shapes);
    curved ||= copper.curved;
  }
  return { kind: 'copper', shapes, curved };
}

const local = ({ x, y }: KicadXY): FinePoint => ({ x: fine(x), y: fine(y) });

/** The copper of one primitive of a custom pad, in the pad's frame, or what makes it unsupported. */
function primitiveCopper(primitive: KicadGraphic): { shapes: PadCopper[]; curved: boolean } | string {
  const stroke = fine(primitive.width ?? '0');
  // A rectangle or circle written without `(fill …)` is filled if it has no stroke, as older versions mean it.
  const filled = primitive.fill === undefined ? primitive.kind === 'poly' || stroke === 0 : primitive.fill !== 'no' && primitive.fill !== 'none';
  /** The capsules of the stroke along the points, back to the first if `closed`. */
  const strokeOf = (points: readonly FinePoint[], closed: boolean): PadCopper[] => {
    if (stroke <= 0) return [];
    const ends = closed ? points : points.slice(0, -1);
    return ends.map((a, index) => ({ kind: 'capsule', a, b: points[(index + 1) % points.length] ?? a, width: stroke }));
  };
  switch (primitive.kind) {
    case 'line':
      return { shapes: strokeOf([local(primitive.start), local(primitive.end)], false), curved: stroke > 0 };
    case 'arc':
      return { shapes: strokeOf(arcThrough(local(primitive.start), local(primitive.mid), local(primitive.end), CHORD_TOLERANCE), false), curved: true };
    case 'curve': {
      const [p0, p1, p2, p3, ...more] = primitive.points.map(local);
      if (p0 === undefined || p1 === undefined || p2 === undefined || p3 === undefined || more.length > 0) return 'a Bézier curve of other than 4 points';
      return { shapes: strokeOf(bezierPoints([p0, p1, p2, p3], CHORD_TOLERANCE), false), curved: true };
    }
    case 'circle': {
      const center = local(primitive.center);
      const end = local(primitive.end);
      const radius = Math.sqrt((end.x - center.x) ** 2 + (end.y - center.y) ** 2);
      // A circle of no radius and no stroke has no copper.
      if (radius === 0 && stroke <= 0) return { shapes: [], curved: false };
      // A stroke at least as wide as the circle covers its inside too.
      if (filled || stroke >= 2 * radius) return { shapes: [{ kind: 'circle', center, diameter: 2 * radius + stroke }], curved: true };
      return { shapes: strokeOf(circlePoints(center, end, CHORD_TOLERANCE), true), curved: true };
    }
    case 'rect': {
      const { start, end } = primitive;
      const points = [start, { x: end.x, y: start.y }, end, { x: start.x, y: end.y }].map(local);
      return { shapes: [...(filled ? [{ kind: 'polygon', points } as const] : []), ...strokeOf(points, true)], curved: stroke > 0 };
    }
    case 'poly': {
      const points = withoutRepeats(ptsPoints(primitive.points, local, CHORD_TOLERANCE));
      if (points.length < 3) return 'a polygon of fewer than three points';
      const curved = stroke > 0 || primitive.points.some(({ kind }) => kind === 'arc');
      return { shapes: [...(filled ? [{ kind: 'polygon', points } as const] : []), ...strokeOf(points, true)], curved };
    }
  }
}

/** The points without consecutive repeats, the last against the first too. */
function withoutRepeats(points: readonly FinePoint[]): FinePoint[] {
  const same = (a: FinePoint | undefined, b: FinePoint | undefined): boolean => a !== undefined && b !== undefined && a.x === b.x && a.y === b.y;
  const kept = points.filter((point, index) => index === 0 || !same(point, points[index - 1]));
  while (kept.length > 1 && same(kept[0], kept.at(-1))) kept.pop();
  return kept;
}
