import { describe, expect, it } from 'vitest';
import type { Point } from '../../../src/geom/point.js';
import { boardOutline, flattenArc } from '../../../src/kicad/outline.js';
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

  it('reports kicad-outline-unsupported for a Bézier curve', () => {
    expect(messages(`${rect(0, 0, 20, 20)} (gr_curve (pts (xy 0 0) (xy 5 -5) (xy 10 -5) (xy 20 0)) ${edge})`)).toEqual([
      'kicad-outline-unsupported: gr_curve: a Bézier curve cannot be an outline',
    ]);
  });

  it('reports kicad-outline-unsupported for a loop without area', () => {
    expect(messages(`(gr_poly (pts (xy 0 0) (xy 10 0) (xy 20 0)) ${edge} (fill none))`)).toEqual([
      'kicad-outline-unsupported: gr_poly: it encloses no area',
    ]);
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
