import { describe, expect, it } from 'vitest';
import { pointSkeletonDistance } from '../../../src/geom/distance.js';
import { type Shape, bbox } from '../../../src/geom/shapes.js';
import { boundaryOf, distanceTo, errorCodes, exported, footprint, kicadBoard, padOf } from './helpers.js';

const outline = '(gr_rect (start 0 0) (end 40 40) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))';
const board = (pads: string): string => kicadBoard(`${footprint('H1', '20 20', pads)} ${outline}`);
const npth = (shape: string, size: string, drill: string, layers = '"*.Cu" "*.Mask"'): string =>
  `(pad "" np_thru_hole ${shape} (at 0 0) (size ${size}) (drill ${drill}) (layers ${layers}) (net "X"))`;

const holeRadii = (shapes: readonly { shape: Shape }[]): number[] => shapes.map(({ shape }) => shape.radius);

describe('exportKicadPcb: unplated pads (B18)', () => {
  it('exports a circle smaller than its drill as a hole of the drill size', () => {
    const { board: built } = exported(board(npth('circle', '1 1', '1.5')));
    expect(built.pads).toEqual([]);
    expect(built.holes).toEqual([{ shape: { skeleton: { kind: 'point', at: { x: 200_000, y: -200_000 } }, radius: 7500 }, exemptNet: null }]);
  });

  it('exports a pad without a copper layer as a hole', () => {
    const { board: built } = exported(board(npth('circle', '3 3', '2', '"*.Mask"')));
    expect(built.pads).toEqual([]);
    expect(holeRadii(built.holes)).toEqual([10_000]);
  });

  it('cuts a hole through both layers when the copper is on F.Cu only', () => {
    const { board: built, dsn } = exported(board(npth('circle', '2 2', '2', '"F.Cu" "F.Mask"')));
    expect(holeRadii(built.holes)).toEqual([10_000]);
    expect(dsn).toContain('(keepout "" (circle F.Cu 2000 0 0))');
    expect(dsn).toContain('(keepout "" (circle B.Cu 2000 0 0))');
  });

  it('exports an oval larger than its drill, a rectangle and a circle larger than its drill as pins without a net', () => {
    const { board: built } = exported(
      board(`${npth('oval', '2.6 1.9', '1.9')} ${npth('rect', '1.9 1.9', '1.9')} ${npth('circle', '5.1 5.1', '4.3')}`),
    );
    expect(built.pads.map(({ pin, net, smd, copper }) => ({ pin, net, smd, layers: copper.map(({ layer }) => layer) }))).toEqual([
      { pin: '', net: null, smd: false, layers: [0, 1] },
      { pin: '@1', net: null, smd: false, layers: [0, 1] },
      { pin: '@2', net: null, smd: false, layers: [0, 1] },
    ]);
    expect(built.nets).toEqual([]);
    // Their drills are concentric: one hole, the largest.
    expect(holeRadii(built.holes)).toEqual([21_500]);
  });

  it('drills the hole of an unplated pad whose copper reaches beyond its drill through every layer, as KiCad 10 does', () => {
    // The pads "T1" and "T2" of github-samoklava.
    const { board: built, dsn } = exported(board(npth('circle', '1 1', '0.9')));
    expect(built.pads.map(({ net, copper }) => ({ net, radii: copper.map(({ shape }) => shape.radius) }))).toEqual([{ net: null, radii: [5000, 5000] }]);
    expect(built.holes).toEqual([{ shape: { skeleton: { kind: 'point', at: { x: 200_000, y: -200_000 } }, radius: 4500 }, exemptNet: null }]);
    expect(dsn).toContain('(keepout "" (circle F.Cu 900 0 0))');
    expect(dsn).toContain('(keepout "" (circle B.Cu 900 0 0))');
  });

  it('covers the slot of a rectangular unplated pad with circles, at the hole whatever the offset of the copper', () => {
    const { board: built } = exported(board(npth('rect', '3.2 2', 'oval 2.8 1.5 (offset 0.5 0)')));
    expect(padOf(built, 'H1', '').center).toEqual({ x: 200_000, y: -200_000 });
    // The stadium of the slot: radius 0.75 mm around (20 ± 0.65, 20) mm, not moved by the offset.
    const slot: Shape = { skeleton: { kind: 'segment', a: { x: 193_500, y: -200_000 }, b: { x: 206_500, y: -200_000 } }, radius: 7500 };
    const circles = built.holes.map(({ shape }) => shape);
    expect(circles.length).toBeGreaterThan(1);
    for (const point of boundaryOf(slot)) expect(distanceTo(point, circles)).toBeLessThanOrEqual(1e-6);
  });

  it('covers a slot with circles that reach at most 5 µm beyond it', () => {
    const { board: built } = exported(board(npth('oval', '1 3', 'oval 1 3')));
    // The stadium of the slot: radius 0.5 mm around (20, 21 ± 1) mm, y down.
    const slot: Shape = { skeleton: { kind: 'segment', a: { x: 200_000, y: -200_000 + 10_000 }, b: { x: 200_000, y: -200_000 - 10_000 } }, radius: 5000 };
    const circles = built.holes.map(({ shape }) => shape);
    expect(circles.length).toBeGreaterThan(1);
    for (const { skeleton, radius } of circles) {
      expect(skeleton.kind).toBe('point');
      if (skeleton.kind === 'point') expect(pointSkeletonDistance(skeleton.at, slot.skeleton) + radius).toBeLessThanOrEqual(5000 + 50 + 1e-6);
    }
    for (const point of boundaryOf(slot)) expect(distanceTo(point, circles)).toBeLessThanOrEqual(1e-6);
  });

  it('keeps the hole of an unplated pad at its position whatever the offset of the drill, as KiCad 10 does', () => {
    const { board: built } = exported(board(npth('circle', '2 2', '2 (offset 1 0)', '"*.Mask"')));
    expect(built.holes).toEqual([{ shape: { skeleton: { kind: 'point', at: { x: 200_000, y: -200_000 } }, radius: 10_000 }, exemptNet: null }]);
  });

  it('reports kicad-pad-unsupported for an unplated pad without a drill, or with an offset but no drill size', () => {
    expect(errorCodes(board('(pad "" np_thru_hole circle (at 0 0) (size 2 2) (layers "*.Cu"))'))).toEqual(['kicad-pad-unsupported']);
    expect(errorCodes(board(npth('circle', '2 2', '(offset 1 0)', '"*.Mask"')))).toEqual(['kicad-pad-unsupported']);
  });
});

describe('exportKicadPcb: pads', () => {
  it('skips a pad without copper, such as a paste-only pad', () => {
    const { board: built } = exported(board('(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Paste") (net "A"))'));
    expect(built.pads).toEqual([]);
    expect(built.components.map(({ ref }) => ref)).toEqual(['H1']);
  });

  it('names repeated pad numbers <number>@<k>, all on their net', () => {
    const pad = (x: number): string => `(pad "1" smd rect (at ${x} 0) (size 1 1) (layers "F.Cu") (net "A"))`;
    const { board: built } = exported(board(`${pad(-2)} ${pad(0)} ${pad(2)}`));
    expect(built.pads.map(({ pin, net }) => [pin, net === null ? null : built.nets[net]?.name])).toEqual([
      ['1', 'A'],
      ['1@1', 'A'],
      ['1@2', 'A'],
    ]);
    expect(padOf(built, 'H1', '1@2').center).toEqual({ x: 220_000, y: -200_000 });
  });

  it('exports a trapezoid without a delta as a rectangle, and clamps roundrect ratios at 1/2', () => {
    const { board: built } = exported(
      board(
        '(pad "1" smd trapezoid (at 0 0) (size 2 1) (rect_delta 0 0) (layers "F.Cu") (net "A")) ' +
          '(pad "2" smd roundrect (at 3 0) (size 2 1) (roundrect_rratio 0.9) (layers "F.Cu") (net "A"))',
      ),
    );
    const [trapezoid, round] = built.pads;
    expect(trapezoid?.copper.map(({ shape }) => shape.skeleton.kind)).toEqual(['region']);
    // A full rounding is a capsule: every boundary point is 0.5 mm from the spine from (22.5, 20) to (23.5, 20) mm.
    const spine: Shape = { skeleton: { kind: 'segment', a: { x: 225_000, y: -200_000 }, b: { x: 235_000, y: -200_000 } }, radius: 5000 };
    for (const { shape } of round?.copper ?? []) {
      for (const point of boundaryOf(shape)) expect(Math.abs(pointSkeletonDistance(point, spine.skeleton) - 5000)).toBeLessThanOrEqual(10);
    }
  });

  it('exports an unfilled custom polygon with a stroke as its edges', () => {
    const { board: built } = exported(
      board(
        '(pad "1" smd custom (at 0 0) (size 0.4 0.4) (layers "F.Cu") (net "A") (options (anchor circle)) ' +
          '(primitives (gr_poly (pts (xy 0 0) (xy 2 0) (xy 2 2)) (width 0.2) (fill no))))',
      ),
    );
    const kinds = padOf(built, 'H1', '1').copper.map(({ shape }) => [shape.skeleton.kind, shape.radius]);
    expect(kinds).toEqual([
      ['point', 2000],
      ['segment', 1000],
      ['segment', 1000],
      ['segment', 1000],
    ]);
  });

  it('reports kicad-pad-unsupported for a trapezoid with a delta and a custom pad with a curve of other than 4 points', () => {
    expect(errorCodes(board('(pad "1" smd trapezoid (at 0 0) (size 2 1) (rect_delta 0 0.2) (layers "F.Cu"))'))).toEqual(['kicad-pad-unsupported']);
    expect(
      errorCodes(board('(pad "1" smd custom (at 0 0) (size 1 1) (layers "F.Cu") (primitives (gr_curve (pts (xy 0 0) (xy 1 1) (xy 2 0)) (width 0.2))))')),
    ).toEqual(['kicad-pad-unsupported']);
  });
});

describe('exportKicadPcb: drill offsets', () => {
  const near = (box: ReturnType<typeof bbox>, expected: ReturnType<typeof bbox>): void => {
    for (const key of ['minX', 'minY', 'maxX', 'maxY'] as const) expect(Math.abs(box[key] - expected[key])).toBeLessThanOrEqual(1e-6);
  };

  it('moves the copper of a pad by the offset of its drill, turned with the pad, and keeps the pin at the hole', () => {
    const { board: built } = exported(board('(pad "1" thru_hole rect (at 0 0 90) (size 2.6 1.6) (drill 1 (offset 0.6 0)) (layers "*.Cu") (net "A"))'));
    const pad = padOf(built, 'H1', '1');
    expect(pad.center).toEqual({ x: 200_000, y: -200_000 });
    expect(pad.copper).toHaveLength(2);
    // Turned by 90°, the pad's x is up: the copper is 1.6 mm wide, 2.6 mm high, and centred 0.6 mm above the hole.
    for (const { shape } of pad.copper) near(bbox(shape), { minX: 192_000, maxX: 208_000, minY: -207_000, maxY: -181_000 });
  });

  it('moves the copper of a pad on the back by the offset as KiCad writes it there', () => {
    const { board: built } = exported(kicadBoard(`${footprint('H1', '20 20 180', '(pad "1" smd rect (at 0 0 180) (size 2 1) (drill (offset 1 0)) (layers "B.Cu") (net "A"))', 'B')} ${outline}`));
    const [copper] = padOf(built, 'H1', '1').copper;
    // At 180°, the pad's x runs to the left of the board.
    near(bbox(copper?.shape ?? { skeleton: { kind: 'point', at: { x: 0, y: 0 } }, radius: 0 }), { minX: 180_000, maxX: 200_000, minY: -205_000, maxY: -195_000 });
  });

  it('reads (drill (offset …)) without a size as moving the copper of a pad without a hole', () => {
    const { board: built, diagnostics } = exported(board('(pad "1" connect oval (at 0 0) (size 0.8 2.4) (drill (offset 0 0.8)) (layers "F.Cu") (net "A"))'));
    expect(diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(built.holes).toEqual([]);
    const [copper] = padOf(built, 'H1', '1').copper;
    expect(copper?.shape.radius).toBe(4000);
    // The capsule of 2.4 mm, moved 0.8 mm down the page: from the pad's position to 1.6 mm below it.
    near(bbox(copper?.shape ?? { skeleton: { kind: 'point', at: { x: 0, y: 0 } }, radius: 0 }), { minX: 196_000, maxX: 204_000, minY: -220_000, maxY: -196_000 });
  });
});

describe('exportKicadPcb: custom pad primitives', () => {
  /** The copper of a custom pad at (20, 20) mm with a circle anchor of 0.4 mm and the primitives, without the anchor. */
  const primitives = (body: string): Shape[] => {
    const { board: built } = exported(board(`(pad "1" smd custom (at 0 0) (size 0.4 0.4) (layers "F.Cu") (net "A") (options (anchor circle)) (primitives ${body}))`));
    const [anchor, ...rest] = padOf(built, 'H1', '1').copper.map(({ shape }) => shape);
    expect(anchor).toEqual({ skeleton: { kind: 'point', at: { x: 200_000, y: -200_000 } }, radius: 2000 });
    return rest;
  };
  const center = { x: 200_000, y: -200_000 };
  const ends = (shapes: readonly Shape[]): { x: number; y: number }[] => shapes.flatMap(({ skeleton }) => (skeleton.kind === 'segment' ? [skeleton.a, skeleton.b] : []));

  it('exports a gr_line by its stroke', () => {
    expect(primitives('(gr_line (start 0 0) (end 1 0) (width 0.2))')).toEqual([
      { skeleton: { kind: 'segment', a: { x: 200_000, y: -200_000 }, b: { x: 210_000, y: -200_000 } }, radius: 1000 },
    ]);
  });

  it('exports a gr_arc by the stroke of its chords, each end on the arc', () => {
    // A half circle of 1 mm around the pad, through the point below it.
    const shapes = primitives('(gr_arc (start 1 0) (mid 0 1) (end -1 0) (width 0.2))');
    expect(shapes.length).toBeGreaterThan(8);
    for (const shape of shapes) expect([shape.skeleton.kind, shape.radius]).toEqual(['segment', 1000]);
    for (const { x, y } of ends(shapes)) {
      expect(Math.abs(Math.hypot(x - center.x, y - center.y) - 10_000)).toBeLessThanOrEqual(1);
      expect(y).toBeLessThanOrEqual(center.y + 1);
    }
  });

  it('exports a gr_curve by the stroke of its chords, from its start to its end', () => {
    const shapes = primitives('(gr_curve (pts (xy 0 0) (xy 1 -1) (xy 2 -1) (xy 3 0)) (width 0.2))');
    const points = ends(shapes);
    expect(points[0]).toEqual(center);
    expect(points.at(-1)).toEqual({ x: 230_000, y: -200_000 });
    // The curve rises 0.75 mm at its middle.
    expect(Math.max(...points.map(({ y }) => y))).toBe(-192_500);
  });

  it('exports a gr_circle filled, or with a stroke as wide as itself, as a disc, and outlined as the stroke of its chords', () => {
    expect(primitives('(gr_circle (center 0 0) (end 1 0) (width 0.2) (fill yes))')).toEqual([{ skeleton: { kind: 'point', at: center }, radius: 11_000 }]);
    expect(primitives('(gr_circle (center 0 0) (end 0.1 0) (width 0.4) (fill no))')).toEqual([{ skeleton: { kind: 'point', at: center }, radius: 3000 }]);
    const ring = primitives('(gr_circle (center 0 0) (end 1 0) (width 0.2) (fill no))');
    expect(ring.length).toBeGreaterThan(8);
    for (const { x, y } of ends(ring)) expect(Math.abs(Math.hypot(x - center.x, y - center.y) - 10_000)).toBeLessThanOrEqual(1);
  });

  it('exports no copper for a gr_circle of no radius and no stroke, filled or not', () => {
    expect(primitives('(gr_circle (center 0.5 0) (end 0.5 0) (width 0) (fill no))')).toEqual([]);
    expect(primitives('(gr_circle (center 0.5 0) (end 0.5 0) (width 0) (fill yes))')).toEqual([]);
    expect(primitives('(gr_circle (center 0.5 0) (end 0.5 0) (width 0.2) (fill no))')).toEqual([{ skeleton: { kind: 'point', at: { x: 205_000, y: -200_000 } }, radius: 1000 }]);
  });

  it('exports a gr_rect filled with its stroke, or outlined by its stroke alone', () => {
    const filled = primitives('(gr_rect (start -1 -1) (end 1 1) (width 0.1) (fill yes))');
    expect(filled.map(({ skeleton, radius }) => [skeleton.kind, radius])).toEqual([['region', 0], ['segment', 500], ['segment', 500], ['segment', 500], ['segment', 500]]);
    expect(bbox(filled[0] ?? filled[1] ?? { skeleton: { kind: 'point', at: center }, radius: 0 })).toEqual({ minX: 190_000, minY: -210_000, maxX: 210_000, maxY: -190_000 });
    expect(primitives('(gr_rect (start -1 -1) (end 1 1) (width 0.1) (fill no))').map(({ skeleton }) => skeleton.kind)).toEqual(['segment', 'segment', 'segment', 'segment']);
  });
});
