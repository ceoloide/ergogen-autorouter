import type { Diagnostic } from '../dsn/diagnostics.js';
import { pointSkeletonDistance } from '../geom/distance.js';
import type { Point } from '../geom/point.js';
import type { FinePoint } from '../geom/transform.js';
import { rotationFromDecimalDegrees } from '../geom/trig.js';
import { decimalToFine, roundHalfEven } from '../geom/units.js';
import type { Dec, KicadAt, KicadCopperGraphic, KicadFootprint, KicadPad, KicadPcb, KicadText } from './document.js';
import { CHORD_TOLERANCE, UNITS_PER_MM, type ToBoard, arcThrough, bezierPoints, boardTransform, circlePoints, flattenArc, ptsPoints } from './outline.js';
import { type PadCopper, exportPad } from './pads.js';

/** An area of one copper layer that tracks and vias stay out of, y up on the unit grid: an outline, then its holes. */
export interface CopperKeepout {
  readonly layer: string;
  readonly rings: readonly (readonly Point[])[];
}

/** A shape of copper in board units, y up: a filled polygon, a disc, or a stroke of a radius along points. */
type Piece =
  | { readonly kind: 'polygon'; readonly points: readonly FinePoint[] }
  | { readonly kind: 'disc'; readonly center: FinePoint; readonly radius: number }
  | { readonly kind: 'stroke'; readonly points: readonly FinePoint[]; readonly closed: boolean; readonly radius: number };

/** How far a keepout's curves may cut inside the circles they stand for, in units: 5 µm. They are drawn that much wider. */
const KEEPOUT_TOLERANCE = 50;
/** How far a straight piece of a keepout may be from the stroke it covers, in units: 10 µm. It is drawn that much wider. */
const STRAIGHTEN = 100;
/** Covers the rounding of each vertex to the unit grid, and of the copper's own curves to chords. */
const SNAP = 1 + CHORD_TOLERANCE;

/**
 * The advance of each printable ASCII character in KiCad 10's stroke font, in font widths, as measured from its copper
 * and rounded up to the next hundredth. A line's copper lies within the sum of its advances, laid out as `(justify …)`
 * says, widened at each end by the stroke and `INK_MARGIN` font widths (0.13 measured). Any other character, which is
 * warned of, takes `OTHER_ADVANCE`, more than any measured: a CJK character advances 1.43 font widths.
 */
const ADVANCES: readonly (readonly [number, string])[] = [
  [0.39, '`'],
  [0.48, "!',.:;Iij"],
  [0.53, 'l'],
  [0.58, '^ft'],
  [0.62, 'r'],
  [0.67, '()[\\]{}'],
  [0.72, '~'],
  [0.77, ' "*JT_vy'],
  [0.81, 'Lksxz'],
  [0.86, '?AFVYce'],
  [0.91, 'Eabdghnopqu'],
  [0.96, '$0123456789SXZ|'],
  [1, '#BCDGKPR'],
  [1.05, '/HNOQUw'],
  [1.15, '%MW'],
  [1.24, '&+-<=>'],
  [1.29, '@'],
  [1.34, 'm'],
];
const ADVANCE = new Map(ADVANCES.flatMap(([advance, characters]) => [...characters].map((character) => [character, advance] as const)));
const OTHER_ADVANCE = 1.5;
const INK_MARGIN = 0.15;
/**
 * The stroke of a text without `(thickness …)`, or with one of 0: KiCad 10 draws a fifth of the font width if bold, an
 * eighth if not. Bold is not read, so this takes the wider.
 */
const DEFAULT_THICKNESS = 1 / 5;
/**
 * Lines are 1.61 times the font height apart, and the line of a centred text, an overbar included, reaches 0.93 times
 * the height above its position; `LINE_HEIGHT` times the height per line, centred, holds both, with room to spare.
 */
const LINE_HEIGHT = 2;

const fine = (text: Dec): number => decimalToFine(text, UNITS_PER_MM);

/**
 * The keepouts of the copper of the board's and footprints' graphics and texts, which belong to no net, so that a track
 * of any net keeps `clearance` units from them. A text is kept out by a box that holds any text of its length in KiCad's
 * font. A graphic that names a net is kept out like the others, with a warning, because the export has no copper of a
 * net but that of pads, tracks and zones.
 */
export function copperKeepouts(pcb: KicadPcb, clearance: number): { keepouts: CopperKeepout[]; diagnostics: Diagnostic[] } {
  const board = pcb.copperLayers.map(({ name }) => name);
  const keepouts: CopperKeepout[] = [];
  const diagnostics: Diagnostic[] = [];
  const owned = [
    ...pcb.copperGraphics.map((graphic) => ({ graphic, toBoard: boardTransform(), owner: 'the board', inFootprint: false, path: 'kicad_pcb/gr_' })),
    ...pcb.footprints.flatMap(({ ref, at, copperGraphics }) =>
      copperGraphics.map((graphic) => ({ graphic, toBoard: boardTransform(at), owner: `"${ref}"`, inFootprint: true, path: 'kicad_pcb/footprint/fp_' })),
    ),
  ];
  for (const { graphic, toBoard, owner, inFootprint, path } of owned) {
    const what = `the ${graphic.kind === 'text' ? 'text' : `graphic "${graphic.kind}"`} on ${graphic.layer} of ${owner}`;
    if (!board.includes(graphic.layer)) {
      diagnostics.push({ severity: 'error', code: 'kicad-layers-unsupported', message: `${what} is not on a copper layer of the board`, path });
      continue;
    }
    if (graphic.net !== undefined) {
      diagnostics.push({
        severity: 'warning',
        code: 'kicad-copper-graphic-net',
        message: `${what} has the net "${graphic.net}", but is kept out as copper of no net`,
        path,
      });
    }
    if (graphic.kind === 'text') {
      const unmeasured = unmeasuredText(graphic.text);
      if (unmeasured !== undefined) {
        diagnostics.push({
          severity: 'warning',
          code: 'kicad-copper-text-unmeasured',
          message: `${what} has ${unmeasured}, so its copper may reach beyond the box it is kept out by`,
          path,
        });
      }
    }
    const pieces = graphic.kind === 'text' ? [textBox(graphic, toBoard, inFootprint)] : graphicPieces(graphic, toBoard);
    if (typeof pieces === 'string') {
      diagnostics.push({ severity: 'error', code: 'kicad-copper-graphic-unsupported', message: `${what} is ${pieces}`, path });
      continue;
    }
    for (const rings of pieces.flatMap((piece) => grown(piece, clearance))) keepouts.push({ layer: graphic.layer, rings });
  }
  return { keepouts, diagnostics };
}

/**
 * The keepouts of the pads of a footprint whose own clearance is larger than `clearance`, the one that the export gives
 * every net, so that tracks keep the pad's: its copper, or the hole of an unplated pad, grown by it on each of its
 * layers. Only a pad without a net can be kept out, because a keepout holds off the pad's own net too; a pad with a net
 * keeps the net's clearance, with a warning.
 */
export function padKeepouts(footprint: KicadFootprint, layers: readonly string[], clearance: number): { keepouts: CopperKeepout[]; diagnostics: Diagnostic[] } {
  const keepouts: CopperKeepout[] = [];
  const diagnostics: Diagnostic[] = [];
  const toBoard = boardTransform(footprint.at);
  for (const pad of footprint.pads) {
    const own = pad.clearance === undefined ? 0 : fine(pad.clearance);
    if (own <= clearance) continue;
    const exported = exportPad(pad);
    if (exported.kind !== 'copper' && exported.kind !== 'hole') continue;
    if (pad.net !== undefined && pad.type !== 'np_thru_hole') {
      diagnostics.push({
        severity: 'warning',
        code: 'kicad-pad-clearance-unsupported',
        message: `pad "${pad.number}" of "${footprint.ref}" has a clearance of ${pad.clearance ?? ''} mm, but keeps that of its net "${pad.net}"`,
        path: 'kicad_pcb/footprint/pad',
      });
      continue;
    }
    const place = padPlacement(pad, toBoard);
    const pieces = exported.kind === 'hole' ? exported.circles.map(({ center, diameter }) => padPiece({ kind: 'circle', center, diameter }, place)) : exported.shapes.map((shape) => padPiece(shape, place));
    // A hole goes through every layer.
    const on = exported.kind === 'hole' ? layers : pad.copper;
    for (const rings of pieces.flatMap((piece) => grown(piece, own))) for (const layer of on) keepouts.push({ layer, rings });
  }
  return { keepouts, diagnostics };
}

/** Maps a point of a pad's own frame, x right and y down, to the board: KiCad writes a pad's angle board-absolute. */
function padPlacement(pad: KicadPad, toBoard: ToBoard): (point: FinePoint) => FinePoint {
  const center = toBoard(pad.at);
  const { cos, sin } = rotationFromDecimalDegrees(pad.at.angle ?? '0');
  return ({ x, y }) => ({ x: center.x + cos * x + sin * y, y: center.y + sin * x - cos * y });
}

function padPiece(shape: PadCopper, place: (point: FinePoint) => FinePoint): Piece {
  switch (shape.kind) {
    case 'circle':
      return { kind: 'disc', center: place(shape.center), radius: shape.diameter / 2 };
    case 'capsule':
      return { kind: 'stroke', points: [place(shape.a), place(shape.b)], closed: false, radius: shape.width / 2 };
    case 'polygon':
      return { kind: 'polygon', points: shape.points.map(place) };
  }
}

/**
 * The copper of a graphic: a closed shape filled as `(fill …)` says, and its stroke; or what makes it unsupported. A
 * rectangle or circle written without `(fill …)` is filled only if it has no stroke, as KiCad reads it; a polygon is.
 */
function graphicPieces(graphic: Exclude<KicadCopperGraphic, KicadText>, toBoard: ToBoard): Piece[] | string {
  const radius = fine(graphic.width ?? '0') / 2;
  const filled = graphic.fill === undefined ? graphic.kind === 'poly' || radius === 0 : graphic.fill !== 'no' && graphic.fill !== 'none';
  const outline = (points: readonly FinePoint[], closed: boolean): Piece[] => [
    ...(closed && filled ? [{ kind: 'polygon', points } as const] : []),
    ...(radius > 0 ? [{ kind: 'stroke', points, closed, radius } as const] : []),
  ];
  switch (graphic.kind) {
    case 'line':
      return outline([toBoard(graphic.start), toBoard(graphic.end)], false);
    case 'arc':
      return outline(arcThrough(toBoard(graphic.start), toBoard(graphic.mid), toBoard(graphic.end), CHORD_TOLERANCE), false);
    case 'curve': {
      const [p0, p1, p2, p3, ...more] = graphic.points.map(toBoard);
      if (p0 === undefined || p1 === undefined || p2 === undefined || p3 === undefined || more.length > 0) return `a Bézier curve of ${graphic.points.length} points, not 4`;
      return outline(bezierPoints([p0, p1, p2, p3], CHORD_TOLERANCE), false);
    }
    case 'rect': {
      const { start, end } = graphic;
      return outline([start, { x: end.x, y: start.y }, end, { x: start.x, y: end.y }].map(toBoard), true);
    }
    case 'circle': {
      const center = toBoard(graphic.center);
      const end = toBoard(graphic.end);
      const circle = Math.sqrt((end.x - center.x) ** 2 + (end.y - center.y) ** 2);
      // A stroke at least as wide as the circle covers its inside too.
      if (filled || (radius > 0 && radius >= circle)) return [{ kind: 'disc', center, radius: circle + radius }];
      return outline(circlePoints(center, end, CHORD_TOLERANCE), true);
    }
    case 'poly':
      return outline(ptsPoints(graphic.points, toBoard, CHORD_TOLERANCE), true);
  }
}

/**
 * What may make the copper of a text wider than its box: a text variable, which KiCad replaces by its value, a tab,
 * which reaches to the next tab stop, or a character whose advance was not measured. Undefined if none.
 */
function unmeasuredText(text: string): string | undefined {
  const found = [
    ...(/\$\{[^}]*\}/.test(text) ? ['a text variable'] : []),
    ...(text.includes('\t') ? ['a tab'] : []),
    ...([...text].some((character) => character !== '\n' && character !== '\t' && !ADVANCE.has(character)) ? ['a character other than printable ASCII'] : []),
  ];
  return found.length === 0 ? undefined : found.join(' and ');
}

/**
 * A box that holds the text in KiCad's stroke font. Lines are as wide as their characters' advances, plus the ink
 * margin, and stacked around the text's position; a line runs from the position by `(justify …)`, the other way if
 * mirrored. Where KiCad may turn or mirror the text otherwise (keep upright, a mirrored text at an angle, any text of a
 * footprint), the box reaches to both sides; vertically it does unless the text is centred. KiCad 10 draws the copper
 * of a knockout text beyond its characters by at most the larger of a ninth of the font height and a third of its
 * thickness, as measured; the box of one is grown by a quarter of the height and half the thickness, which is more
 * than either.
 */
function textBox(text: KicadText, toBoard: ToBoard, inFootprint: boolean): Piece {
  const lines = text.text.split('\n');
  const fontWidth = fine(text.width);
  const stroke = text.thickness === undefined ? 0 : fine(text.thickness);
  const thickness = stroke > 0 ? stroke : DEFAULT_THICKNESS * fontWidth;
  // How far the ink may reach beyond the advances at either end of a line.
  const margin = thickness + INK_MARGIN * fontWidth;
  const advances = (line: string): number => [...line].reduce((sum, character) => sum + (ADVANCE.get(character) ?? OTHER_ADVANCE), 0);
  const width = Math.max(...lines.map(advances)) * fontWidth + 2 * margin;
  const height = lines.length * LINE_HEIGHT * fine(text.height) + thickness;
  const angle = ((Number(text.at.angle ?? '0') % 360) + 360) % 360;
  const mirror = text.justify.includes('mirror');
  const turnable = inFootprint || (angle > 90 && angle <= 270) || (mirror && angle !== 0 && angle !== 180);
  const forward = text.justify.includes('right') === mirror;
  let [left, right] = text.justify.includes('left') || text.justify.includes('right') ? (forward ? [-margin, width - margin] : [margin - width, margin]) : [-width / 2, width / 2];
  if (turnable) [left, right] = [-Math.max(-left, right), Math.max(-left, right)];
  const centred = !text.justify.includes('top') && !text.justify.includes('bottom');
  let [bottom, top] = centred ? [-height / 2, height / 2] : [-height, height];
  if (text.knockout === true) {
    const margin = fine(text.height) / 4 + thickness / 2;
    [left, right, bottom, top] = [left - margin, right + margin, bottom - margin, top + margin];
  }
  const at: KicadAt = text.at;
  const anchor = toBoard({ x: at.x, y: at.y });
  const { cos, sin } = rotationFromDecimalDegrees(at.angle ?? '0');
  const corner = (x: number, y: number): FinePoint => ({ x: anchor.x + cos * x - sin * y, y: anchor.y + sin * x + cos * y });
  return { kind: 'polygon', points: [corner(left, bottom), corner(right, bottom), corner(right, top), corner(left, top)] };
}

/**
 * Keepouts that hold every point within `by` of the piece: a polygon is kept out as itself and by the strokes along its
 * edges. Runs of a stroke that stay within `STRAIGHTEN` of a chord are one stroke, that much wider.
 */
function grown(piece: Piece, by: number): Point[][][] {
  switch (piece.kind) {
    case 'disc':
      return [[disc(piece.center, piece.radius + by)]];
    case 'polygon': {
      const ring = snapped(piece.points);
      return [...(ring.length >= 3 ? [[ring]] : []), ...grown({ kind: 'stroke', points: piece.points, closed: true, radius: 0 }, by)];
    }
    case 'stroke': {
      const points = piece.closed && piece.points.length > 1 ? [...piece.points, piece.points[0] ?? { x: 0, y: 0 }] : piece.points;
      return straightened(points).map(([a, b]) => [stadium(a, b, piece.radius + by + STRAIGHTEN)]);
    }
  }
}

/** The chords of runs of points, each run as long as all its points are within `STRAIGHTEN` of its chord. */
function straightened(points: readonly FinePoint[]): [FinePoint, FinePoint][] {
  const chords: [FinePoint, FinePoint][] = [];
  if (points.length === 1) chords.push([points[0] ?? { x: 0, y: 0 }, points[0] ?? { x: 0, y: 0 }]);
  let from = 0;
  while (from < points.length - 1) {
    let to = from + 1;
    const start = points[from] ?? { x: 0, y: 0 };
    const fits = (end: number): boolean => {
      const chord = { kind: 'segment', a: start, b: points[end] ?? start } as const;
      return points.slice(from + 1, end).every((point) => pointSkeletonDistance(point, chord) <= STRAIGHTEN);
    };
    while (to + 1 < points.length && fits(to + 1)) to += 1;
    chords.push([start, points[to] ?? start]);
    from = to;
  }
  return chords;
}

/** A polygon on the unit grid that holds the disc. */
function disc(center: FinePoint, radius: number): Point[] {
  const outer = radius + KEEPOUT_TOLERANCE + SNAP;
  return snapped(circlePoints(center, { x: center.x + outer, y: center.y }, KEEPOUT_TOLERANCE));
}

/** A polygon on the unit grid that holds all points within `radius` of the segment from `a` to `b`. */
function stadium(a: FinePoint, b: FinePoint, radius: number): Point[] {
  const length = Math.sqrt((b.x - a.x) ** 2 + (b.y - a.y) ** 2);
  if (length === 0) return disc(a, radius);
  const outer = radius + KEEPOUT_TOLERANCE + SNAP;
  const along = { x: ((b.x - a.x) / length) * outer, y: ((b.y - a.y) / length) * outer };
  const across = { x: -along.y, y: along.x };
  const at = (p: FinePoint, u: FinePoint, sign: number): FinePoint => ({ x: p.x + sign * u.x, y: p.y + sign * u.y });
  return snapped([
    ...flattenArc(b, at(b, across, 1), at(b, across, -1), KEEPOUT_TOLERANCE, at(b, along, 1)),
    ...flattenArc(a, at(a, across, -1), at(a, across, 1), KEEPOUT_TOLERANCE, at(a, along, -1)),
  ]);
}

/** The points on the unit grid, without consecutive repeats or a repeated closing point. */
function snapped(points: readonly FinePoint[]): Point[] {
  const same = (p: Point, q: Point): boolean => p.x === q.x && p.y === q.y;
  const grid = points.map(({ x, y }) => ({ x: roundHalfEven(x), y: roundHalfEven(y) }));
  const kept = grid.filter((p, index) => index === 0 || !same(p, grid[index - 1] ?? p));
  while (kept.length > 1 && same(kept[0] ?? { x: 0, y: 0 }, kept.at(-1) ?? { x: 1, y: 1 })) kept.pop();
  return kept;
}
