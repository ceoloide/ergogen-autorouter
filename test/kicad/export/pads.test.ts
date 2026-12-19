import { describe, expect, it } from 'vitest';
import { pointSkeletonDistance } from '../../../src/geom/distance.js';
import type { Shape } from '../../../src/geom/shapes.js';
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
    expect(built.holes).toEqual([]);
    expect(built.pads.map(({ pin, net, smd, copper }) => ({ pin, net, smd, layers: copper.map(({ layer }) => layer) }))).toEqual([
      { pin: '', net: null, smd: false, layers: [0, 1] },
      { pin: '@1', net: null, smd: false, layers: [0, 1] },
      { pin: '@2', net: null, smd: false, layers: [0, 1] },
    ]);
    expect(built.nets).toEqual([]);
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

  it('reports kicad-pad-unsupported for an unplated pad without a drill', () => {
    expect(errorCodes(board('(pad "" np_thru_hole circle (at 0 0) (size 2 2) (layers "*.Cu"))'))).toEqual(['kicad-pad-unsupported']);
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

  it('reports kicad-pad-unsupported for a trapezoid with a delta and a custom pad with another primitive', () => {
    expect(errorCodes(board('(pad "1" smd trapezoid (at 0 0) (size 2 1) (rect_delta 0 0.2) (layers "F.Cu"))'))).toEqual(['kicad-pad-unsupported']);
    expect(
      errorCodes(board('(pad "1" smd custom (at 0 0) (size 1 1) (layers "F.Cu") (primitives (gr_circle (center 0 0) (end 1 0) (width 0) (fill yes))))')),
    ).toEqual(['kicad-pad-unsupported']);
  });
});
