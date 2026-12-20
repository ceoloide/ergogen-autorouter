import { describe, expect, it } from 'vitest';
import { pointSkeletonDistance } from '../../../src/geom/distance.js';
import type { Point } from '../../../src/geom/point.js';
import { boardOutline, circlePoints, flattenArc } from '../../../src/kicad/outline.js';
import { parseKicadPcb } from '../../../src/kicad/parse.js';
import { errorCodes, exported, footprint, kicadBoard, warningCodes } from './helpers.js';

const edge = '(stroke (width 0.1) (type solid)) (layer "Edge.Cuts")';
const rect = (x0: number, y0: number, x1: number, y1: number, kind = 'gr'): string => `(${kind}_rect (start ${x0} ${y0}) (end ${x1} ${y1}) ${edge} (fill none))`;
const line = (x0: number, y0: number, x1: number, y1: number): string => `(gr_line (start ${x0} ${y0}) (end ${x1} ${y1}) ${edge})`;

function outlineOf(body: string): ReturnType<typeof boardOutline> {
  const { pcb, diagnostics } = parseKicadPcb(kicadBoard(body));
  if (pcb === undefined) throw new Error(diagnostics.map(({ message }) => message).join('; '));
  return boardOutline(pcb);
}

const messages = (body: string): string[] => outlineOf(body).diagnostics.map(({ code, message }) => `${code}: ${message}`);
const mm = (x: number, y: number): Point => ({ x: x * 10_000, y: (0 - y) * 10_000 });

/** The distance from p to the nearest edge of the polyline, closed if `closed`. */
function polylineDistance(p: Point, points: readonly Point[], closed: boolean): number {
  const edges = closed ? points.length : points.length - 1;
  let nearest = Infinity;
  for (let index = 0; index < edges; index++) {
    const a = points[index] ?? p;
    nearest = Math.min(nearest, pointSkeletonDistance(p, { kind: 'segment', a, b: points[(index + 1) % points.length] ?? a }));
  }
  return nearest;
}

describe('boardOutline', () => {
  it('gives two separate outlines two rings of one boundary', () => {
    const outline = outlineOf(`${rect(0, 0, 10, 10)} ${rect(20, 0, 30, 10)}`);
    expect(outline).toEqual({ rings: [[mm(0, 0), mm(10, 0), mm(10, 10), mm(0, 10)], [mm(20, 0), mm(30, 0), mm(30, 10), mm(20, 10)]], cutouts: [], diagnostics: [] });
    const { board, dsn } = exported(kicadBoard(`${rect(0, 0, 10, 10)} ${rect(20, 0, 30, 10)}`));
    expect(dsn).toContain('(boundary');
    const skeleton = board.outline?.shape.skeleton;
    expect(skeleton?.kind === 'region' ? skeleton.rings.length : 0).toBe(2);
  });

  it('skips a zero-length arc and takes a flat arc as its chord', () => {
    const outline = outlineOf(
      `${line(0, 0, 10, 0)} (gr_arc (start 10 0) (mid 10 5) (end 10 10) ${edge}) ${line(10, 10, 0, 10)} ${line(0, 10, 0, 0)}` +
        ` (gr_arc (start 3 3) (mid 3 3) (end 3 3) ${edge})`,
    );
    expect(outline).toEqual({ rings: [[mm(0, 0), mm(10, 0), mm(10, 10), mm(0, 10)]], cutouts: [], diagnostics: [] });
  });

  it('chains lines and arcs in any direction and flattens arcs within 1 µm', () => {
    // A half disc: a diameter and an arc through (5, 5), y down, drawn end to end the wrong way round.
    const { rings } = outlineOf(`(gr_arc (start 0 0) (mid 5 5) (end 10 0) ${edge}) ${line(0, 0, 10, 0)}`);
    const [ring = []] = rings;
    const center = mm(5, 0);
    const curved = ring.filter(({ y }) => y < 0);
    expect(curved.length).toBeGreaterThan(50);
    for (const [index, point] of ring.entries()) {
      const next = ring[(index + 1) % ring.length] ?? point;
      expect(Math.hypot(point.x - center.x, point.y - center.y)).toBeLessThanOrEqual(50_000 + Math.SQRT1_2);
      if (point.y === 0 && next.y === 0) continue;
      const middle = { x: (point.x + next.x) / 2, y: (point.y + next.y) / 2 };
      expect(Math.hypot(middle.x - center.x, middle.y - center.y)).toBeGreaterThanOrEqual(50_000 - 10);
    }
  });

  it('flattens a circle within 1 µm', () => {
    const { rings } = outlineOf(`(gr_circle (center 0 0) (end 3 0) ${edge} (fill none))`);
    const [ring = []] = rings;
    for (const [index, point] of ring.entries()) {
      const next = ring[(index + 1) % ring.length] ?? point;
      expect(Math.abs(Math.hypot(point.x, point.y) - 30_000)).toBeLessThanOrEqual(Math.SQRT1_2);
      expect(Math.hypot((point.x + next.x) / 2, (point.y + next.y) / 2)).toBeGreaterThanOrEqual(30_000 - 10);
    }
  });

  it('flattens an arc by halving only: at most 1 µm from the arc and on it at every vertex', () => {
    const points = flattenArc({ x: 0, y: 0 }, { x: 1_000_000, y: 0 }, { x: 0, y: 1_000_000 }, 9);
    for (const point of points) expect(Math.abs(Math.hypot(point.x, point.y) - 1_000_000)).toBeLessThan(1e-6);
    expect(points).toHaveLength(2 ** Math.ceil(Math.log2(Math.PI / 2 / (2 * Math.acos(1 - 9 / 1_000_000)))) + 1);
  });

  it('keeps two footprint cutouts that share an edge as two cutouts', () => {
    const body =
      `${rect(0, 0, 40, 40)}` +
      footprint('H1', '10 20', rect(-2, -2, 2, 2, 'fp')) +
      footprint('H2', '14 20', rect(-2, -2, 2, 2, 'fp'));
    expect(outlineOf(body).cutouts).toEqual([
      [mm(8, 18), mm(12, 18), mm(12, 22), mm(8, 22)],
      [mm(12, 18), mm(16, 18), mm(16, 22), mm(12, 22)],
    ]);
    const { board, dsn } = exported(kicadBoard(body));
    expect(dsn.match(/\(keepout "" \(polygon signal/g)).toHaveLength(2);
    expect(board.cutouts).toHaveLength(2);
  });

  it('places a footprint cutout rotated by 15°', () => {
    const { cutouts } = outlineOf(`${rect(0, 0, 40, 40)}${footprint('H1', '20 20 15', rect(-2, -1, 2, 1, 'fp'))}`);
    const t = (15 * Math.PI) / 180;
    // KiCad turns y-down points by `(x cos t + y sin t, −x sin t + y cos t)`.
    const expected = [
      [-2, -1],
      [2, -1],
      [2, 1],
      [-2, 1],
    ].map(([x = 0, y = 0]) => mm(20 + x * Math.cos(t) + y * Math.sin(t), 20 - x * Math.sin(t) + y * Math.cos(t)));
    const [cutout = []] = cutouts;
    expect(cutout).toHaveLength(4);
    cutout.forEach((point, index) => {
      expect(Math.abs(point.x - (expected[index]?.x ?? 0))).toBeLessThanOrEqual(0.5);
      expect(Math.abs(point.y - (expected[index]?.y ?? 0))).toBeLessThanOrEqual(0.5);
    });
  });

  it('reports kicad-outline-unsupported for a loop inside a cutout', () => {
    expect(messages(`${rect(0, 0, 40, 40)} ${rect(10, 10, 30, 30)} ${rect(15, 15, 25, 25)}`)).toEqual([
      'kicad-outline-unsupported: the outline loop at (15 mm, 15 mm) is inside a cutout',
    ]);
  });

  it('reports kicad-outline-unsupported for a ring with a vertex strictly inside another ring', () => {
    expect(messages(`${rect(0, 0, 20, 20)} ${rect(10, 10, 30, 30)}`)).toEqual([
      'kicad-outline-unsupported: the outline loops at (0 mm, 0 mm) and (10 mm, 10 mm) overlap',
    ]);
  });

  it('chains a Bézier curve, flattened within 1 µm of the curve', () => {
    // A lens: the chord from (0, 0) to (20, 0) mm and a curve back over it, y down.
    const { rings, diagnostics } = outlineOf(`${line(0, 0, 20, 0)} (gr_curve (pts (xy 20 0) (xy 15 -8) (xy 5 -8) (xy 0 0)) ${edge})`);
    expect(diagnostics).toEqual([]);
    const [ring = []] = rings;
    const [p0, p1, p2, p3] = [mm(20, 0), mm(15, -8), mm(5, -8), mm(0, 0)];
    const at = (t: number): Point => {
      const [a, b, c, d] = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];
      return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
    };
    const curve = Array.from({ length: 4001 }, (_, index) => at(index / 4000));
    const curved = ring.filter(({ y }) => y !== 0);
    expect(curved.length).toBeGreaterThan(50);
    // Within 0.9 µm, and 0.07 µm of snapping.
    for (const point of curve) expect(polylineDistance(point, ring, true)).toBeLessThanOrEqual(9 + Math.SQRT1_2);
    for (const [index, point] of ring.entries()) {
      const next = ring[(index + 1) % ring.length] ?? point;
      if (point.y === 0 && next.y === 0) continue;
      expect(polylineDistance(point, curve, false)).toBeLessThanOrEqual(Math.SQRT1_2 + 0.1);
      expect(polylineDistance({ x: (point.x + next.x) / 2, y: (point.y + next.y) / 2 }, curve, false)).toBeLessThanOrEqual(9 + Math.SQRT1_2);
    }
  });

  it('takes a Bézier curve whose control points are its ends as a line, and places an fp_curve with its footprint', () => {
    const square = `${line(0, 0, 10, 0)} ${line(10, 0, 10, 10)} ${line(10, 10, 0, 10)}`;
    expect(outlineOf(`${square} (gr_curve (pts (xy 0 10) (xy 0 10) (xy 0 0) (xy 0 0)) ${edge})`)).toEqual({
      rings: [[mm(0, 0), mm(10, 0), mm(10, 10), mm(0, 10)]],
      cutouts: [],
      diagnostics: [],
    });
    const cutout = footprint('H1', '5 5 90', `(fp_curve (pts (xy -1 0) (xy -1 -1) (xy 1 -1) (xy 1 0)) ${edge}) (fp_line (start 1 0) (end -1 0) ${edge})`);
    const [hole = []] = outlineOf(`${square} ${line(0, 10, 0, 0)} ${cutout}`).cutouts;
    // Turned by 90°, the chord runs from (5, 6) to (5, 4) mm and the curve bulges towards x = 4.25 mm.
    expect(hole).toContainEqual(mm(5, 6));
    expect(hole).toContainEqual(mm(5, 4));
    expect(Math.min(...hole.map(({ x }) => x))).toBe(42_500);
  });

  it('reports kicad-outline-unsupported for a Bézier curve of other than 4 points', () => {
    expect(messages(`${rect(0, 0, 20, 20)} (gr_curve (pts (xy 0 0) (xy 5 -5) (xy 20 0)) ${edge})`)).toEqual([
      'kicad-outline-unsupported: gr_curve: a Bézier curve needs 4 points, not 3',
    ]);
  });

  it('joins two ends at most 10 µm apart at their mid point, with a warning', () => {
    // The corner at (10, 10) mm is drawn 3 µm short in x, and the one at (0, 0) 10 µm off in y.
    const body = `${line(0, 0, 10, 0)} ${line(10, 0, 10, 10)} ${line(10.003, 10, 0, 10)} ${line(0, 10, 0, 0.01)}`;
    expect(outlineOf(body)).toEqual({
      rings: [[mm(0, 0.005), mm(10, 0), mm(10.0015, 10), mm(0, 10)]],
      cutouts: [],
      diagnostics: [{ severity: 'warning', code: 'kicad-outline-gap-closed', message: '2 gaps of up to 10.0 µm between Edge.Cuts ends are closed', path: 'kicad_pcb/Edge.Cuts' }],
    });
    expect(warningCodes(kicadBoard(body))).toEqual(['kicad-outline-gap-closed']);
  });

  it('leaves open two ends more than 10 µm apart, and three ends that are each that close to two others', () => {
    const square = `${line(0, 0, 10, 0)} ${line(10, 0, 10, 10)} ${line(10, 10, 0, 10)}`;
    expect(messages(`${square} ${line(0, 10, 0, 0.011)}`)).toEqual([
      'kicad-outline-open: Edge.Cuts: the outline is open at (0 mm, 0 mm)',
      'kicad-outline-open: Edge.Cuts: the outline is open at (0 mm, 0.011 mm)',
    ]);
    expect(messages(`${square} ${line(0, 10, 0, 0.005)} ${line(0.005, 0, -5, -5)}`)).toEqual([
      'kicad-outline-open: Edge.Cuts: the outline is open at (0 mm, 0 mm)',
      'kicad-outline-open: Edge.Cuts: the outline is open at (0 mm, 0.005 mm)',
      'kicad-outline-open: Edge.Cuts: the outline is open at (0.005 mm, 0 mm)',
      'kicad-outline-open: Edge.Cuts: the outline is open at (-5 mm, -5 mm)',
    ]);
  });

  it('reports kicad-outline-unsupported for a loop without area', () => {
    expect(messages(`(gr_poly (pts (xy 0 0) (xy 10 0) (xy 20 0)) ${edge} (fill none))`)).toEqual([
      'kicad-outline-unsupported: gr_poly: it encloses no area',
    ]);
  });

  it('reports kicad-outline-unsupported for a circle of no radius, and has no point that is not a number', () => {
    expect(messages(`${rect(0, 0, 10, 10)} (gr_circle (center 5 5) (end 5 5) ${edge} (fill none))`)).toEqual([
      'kicad-outline-unsupported: gr_circle: it encloses no area',
    ]);
    expect(circlePoints({ x: 5, y: 5 }, { x: 5, y: 5 }, 10)).toEqual([{ x: 5, y: 5 }]);
  });

  it('reports kicad-outline-open for an open end and for three ends that meet', () => {
    expect(messages(`${line(0, 0, 10, 0)} ${line(10, 0, 10, 10)}`)).toEqual([
      'kicad-outline-open: Edge.Cuts: the outline is open at (0 mm, 0 mm)',
      'kicad-outline-open: Edge.Cuts: the outline is open at (10 mm, 10 mm)',
    ]);
    expect(messages(`${line(0, 0, 10, 0)} ${line(10, 0, 0, 10)} ${line(0, 10, 0, 0)} ${line(10, 0, 20, 0)}`)).toContain(
      'kicad-outline-open: Edge.Cuts: 3 outline ends meet at (10 mm, 0 mm)',
    );
    expect(errorCodes(kicadBoard(`${line(0, 0, 10, 0)} ${line(10, 0, 10, 10)}`))).toEqual(['kicad-outline-open', 'kicad-outline-open']);
  });

  it('warns kicad-outline-missing and exports no boundary without Edge.Cuts', () => {
    const text = kicadBoard('');
    expect(warningCodes(text)).toEqual(['kicad-outline-missing']);
    const { board, dsn } = exported(text);
    expect(board.outline).toBeNull();
    expect(dsn).not.toContain('(boundary');
  });
});
