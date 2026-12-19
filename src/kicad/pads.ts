import type { FinePoint } from '../geom/transform.js';
import { decimalToFine } from '../geom/units.js';
import type { Dec, KicadPad } from './document.js';
import { CHORD_TOLERANCE, UNITS_PER_MM, flattenArc, ptsPoints } from './outline.js';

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
  /** `curved` if some of the copper is round: a circle, an oval, a rounded corner or an arc. */
  | { readonly kind: 'copper'; readonly shapes: readonly PadCopper[]; readonly curved: boolean }
  | { readonly kind: 'unsupported'; readonly reason: string };

/** How much a circle may reach beyond the slot that a row of them covers, in units: 5 µm, half the bench tolerance. */
const SLOT_EXCESS = 50;

const fine = (text: Dec): number => decimalToFine(text, UNITS_PER_MM);
const ORIGIN: FinePoint = { x: 0, y: 0 };

/**
 * The copper of a pad, or its hole if it is an unplated pad whose copper lies within the hole (B18): it has no copper
 * layer, or it is a circle or an oval no larger than its drill either way. Plated drills are not exported.
 */
export function exportPad(pad: KicadPad): PadExport {
  const drillOffset = pad.drill?.offset;
  const centered = drillOffset === undefined || (fine(drillOffset.x) === 0 && fine(drillOffset.y) === 0);
  if (pad.type === 'np_thru_hole') {
    const { drill } = pad;
    if (drill === undefined) return { kind: 'unsupported', reason: 'an unplated pad without a drill' };
    const drillWidth = fine(drill.width);
    const drillHeight = fine(drill.height ?? drill.width);
    const isRound = pad.shape === 'circle' || pad.shape === 'oval';
    const withinHole = pad.copper.length === 0 || (centered && isRound && fine(pad.size.x) <= drillWidth && fine(pad.size.y) <= drillHeight);
    if (withinHole) {
      const offset = drillOffset === undefined ? ORIGIN : { x: fine(drillOffset.x), y: fine(drillOffset.y) };
      return { kind: 'hole', circles: holeCircles(offset, drillWidth, drill.oval ? drillHeight : drillWidth) };
    }
  }
  if (pad.copper.length === 0) return { kind: 'none' };
  return padCopper(pad);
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

function padCopper(pad: KicadPad): PadExport {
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
function roundRect(pad: KicadPad, width: number, height: number): PadExport {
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

/** The anchor of a custom pad, and each of its `gr_poly` primitives: filled, outlined by its stroke, or both. */
function custom(pad: KicadPad, width: number, height: number): PadExport {
  const anchor: PadCopper = pad.anchor === 'rect' ? rectangle(width, height) : { kind: 'circle', center: ORIGIN, diameter: width };
  const shapes: PadCopper[] = [anchor];
  let curved = anchor.kind === 'circle';
  for (const primitive of pad.primitives) {
    if (primitive.kind !== 'poly') return { kind: 'unsupported', reason: `a custom pad with a "gr_${primitive.kind}" primitive` };
    const points = withoutRepeats(ptsPoints(primitive.points, ({ x, y }) => ({ x: fine(x), y: fine(y) }), CHORD_TOLERANCE));
    if (points.length < 3) return { kind: 'unsupported', reason: 'a custom pad with a polygon of fewer than three points' };
    curved ||= primitive.points.some(({ kind }) => kind === 'arc');
    const stroke = fine(primitive.width ?? '0');
    const filled = primitive.fill !== 'no' && primitive.fill !== 'none';
    if (filled) shapes.push({ kind: 'polygon', points });
    if (stroke > 0) {
      curved = true;
      points.forEach((a, index) => shapes.push({ kind: 'capsule', a, b: points[(index + 1) % points.length] ?? a, width: stroke }));
    }
  }
  return { kind: 'copper', shapes, curved };
}

/** The points without consecutive repeats, the last against the first too. */
function withoutRepeats(points: readonly FinePoint[]): FinePoint[] {
  const same = (a: FinePoint | undefined, b: FinePoint | undefined): boolean => a !== undefined && b !== undefined && a.x === b.x && a.y === b.y;
  const kept = points.filter((point, index) => index === 0 || !same(point, points[index - 1]));
  while (kept.length > 1 && same(kept[0], kept.at(-1))) kept.pop();
  return kept;
}
