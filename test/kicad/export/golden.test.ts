import { describe, expect, it } from 'vitest';
import type { Point } from '../../../src/geom/point.js';
import { type Shape, capsule, circle, region } from '../../../src/geom/shapes.js';
import { readFixture } from '../../helpers/fixtures.js';
import { boundaryOf, exported, hausdorff, padOf } from './helpers.js';

// Every pad shape on footprints at 0°, 90° and 15°, front and back. The expected copper is computed here directly
// from KiCad's own frame: with y down, a pad's copper is at `at + Rk(a)·(p + Rk(φ)·s)`, where `a` is the footprint
// angle, `p` the pad position, `φ` the pad angle less the footprint angle, `s` a point of the pad shape and
// `Rk(θ)(x, y) = (x cos θ + y sin θ, −x sin θ + y cos θ)`. A back footprint's pads are written already flipped, so
// the same formula holds; only the layer changes. DSN units are 0.1 µm with y up.

const { board, dsn, diagnostics } = exported(readFixture('kicad/export/every-pad.kicad_pcb'));

const FOOTPRINTS = [
  { ref: 'F0', at: { x: 20, y: 20 }, angle: 0, layer: 0 },
  { ref: 'F90', at: { x: 40, y: 20 }, angle: 90, layer: 0 },
  { ref: 'F15', at: { x: 60, y: 20 }, angle: 15, layer: 0 },
  { ref: 'B0', at: { x: 20, y: 50 }, angle: 0, layer: 1 },
  { ref: 'B90', at: { x: 40, y: 50 }, angle: 90, layer: 1 },
  { ref: 'B15', at: { x: 60, y: 50 }, angle: 15, layer: 1 },
] as const;

type Local = { kind: 'circle'; at: Point; r: number } | { kind: 'capsule'; a: Point; b: Point; r: number } | { kind: 'polygon'; points: Point[]; r: number };

interface PadSpec {
  readonly pin: string;
  readonly net: string;
  readonly at: Point;
  /** The pad angle less the footprint angle. */
  readonly angle: number;
  readonly through: boolean;
  /** In the pad frame, mm, y down. */
  readonly shapes: readonly Local[];
  /** Whether the export flattens a curve of the shape. */
  readonly curved: boolean;
}

const rect = (w: number, h: number): Point[] => [
  { x: -w / 2, y: -h / 2 },
  { x: w / 2, y: -h / 2 },
  { x: w / 2, y: h / 2 },
  { x: -w / 2, y: h / 2 },
];

const PADS: readonly PadSpec[] = [
  { pin: '1', net: 'A', at: { x: -3, y: -2 }, angle: 0, through: false, shapes: [{ kind: 'circle', at: { x: 0, y: 0 }, r: 0.6 }], curved: false },
  {
    pin: '2',
    net: 'B',
    at: { x: 0, y: -2.5 },
    angle: 30,
    through: true,
    shapes: [{ kind: 'capsule', a: { x: -0.4, y: 0 }, b: { x: 0.4, y: 0 }, r: 0.6 }],
    curved: false,
  },
  { pin: '3', net: 'C', at: { x: 3, y: -2 }, angle: 0, through: false, shapes: [{ kind: 'polygon', points: rect(1.5, 0.8), r: 0 }], curved: false },
  {
    // Chamfers of 0.2 × 2 mm at the top left and bottom right corners, y down.
    pin: '4',
    net: 'D',
    at: { x: -3, y: 2 },
    angle: 0,
    through: false,
    shapes: [
      {
        kind: 'polygon',
        points: [
          { x: -0.9, y: -1 },
          { x: 1.3, y: -1 },
          { x: 1.3, y: 0.6 },
          { x: 0.9, y: 1 },
          { x: -1.3, y: 1 },
          { x: -1.3, y: -0.6 },
        ],
        r: 0,
      },
    ],
    curved: false,
  },
  // Corners of radius 0.25 × 1.4 mm: the inner rectangle inflated.
  { pin: '5', net: 'E', at: { x: 0, y: 2 }, angle: 0, through: false, shapes: [{ kind: 'polygon', points: rect(1.3, 0.7), r: 0.35 }], curved: true },
  {
    // A rectangular anchor and a concave polygon.
    pin: '6',
    net: 'F',
    at: { x: 3, y: 2 },
    angle: 0,
    through: false,
    shapes: [
      { kind: 'polygon', points: rect(0.2, 0.2), r: 0 },
      {
        kind: 'polygon',
        points: [
          { x: -0.5, y: -0.625 },
          { x: -0.25, y: -0.625 },
          { x: 0.25, y: 0 },
          { x: -0.25, y: 0.625 },
          { x: -0.5, y: 0.625 },
        ],
        r: 0,
      },
    ],
    curved: false,
  },
];

const rotate = ({ x, y }: Point, degrees: number): Point => {
  const t = (degrees * Math.PI) / 180;
  return { x: x * Math.cos(t) + y * Math.sin(t), y: -x * Math.sin(t) + y * Math.cos(t) };
};

/** The world copper of a pad spec on a footprint, in DSN units. */
function expectedShapes(footprint: (typeof FOOTPRINTS)[number], pad: PadSpec): Shape[] {
  const world = (s: Point): Point => {
    const local = rotate(s, pad.angle);
    const placed = rotate({ x: pad.at.x + local.x, y: pad.at.y + local.y }, footprint.angle);
    return { x: (footprint.at.x + placed.x) * 10_000, y: -(footprint.at.y + placed.y) * 10_000 };
  };
  return pad.shapes.map((shape) => {
    switch (shape.kind) {
      case 'circle':
        return circle(world(shape.at), shape.r * 10_000);
      case 'capsule':
        return capsule(world(shape.a), world(shape.b), shape.r * 10_000);
      case 'polygon': {
        const polygon = region([{ points: shape.points.map(world) }]);
        return shape.r === 0 ? polygon : { skeleton: polygon.skeleton, radius: shape.r * 10_000 };
      }
    }
  });
}

describe('exportKicadPcb: every pad shape on rotated front and back footprints', () => {
  it('exports without diagnostics', () => {
    expect(diagnostics).toEqual([]);
  });

  it('gives every pad its net, its layers and copper within 0.1 µm (1 µm where it flattens a curve)', () => {
    for (const footprint of FOOTPRINTS) {
      for (const spec of PADS) {
        const pad = padOf(board, footprint.ref, spec.pin);
        const where = `${footprint.ref}-${spec.pin}`;
        expect(pad.net === null ? null : board.nets[pad.net]?.name, where).toBe(spec.net);
        expect(pad.smd, where).toBe(!spec.through);
        const layers = [...new Set(pad.copper.map(({ layer }) => layer))];
        expect(layers, where).toEqual(spec.through ? [0, 1] : [footprint.layer]);
        const expected = expectedShapes(footprint, spec);
        const expectedBoundary = expected.flatMap(boundaryOf);
        for (const layer of layers) {
          const actual = pad.copper.filter((copper) => copper.layer === layer).map(({ shape }) => shape);
          expect(hausdorff(actual, expected, expectedBoundary), `${where} on layer ${layer}`).toBeLessThanOrEqual(spec.curved ? 10 : 1.001);
        }
      }
    }
  });

  it('places back footprints mirrored, rotated by the angle plus 180°, and shares one image per side', () => {
    expect(dsn).toContain('(place F0 20000 -20000 front 0)');
    expect(dsn).toContain('(place F15 60000 -20000 front 15)');
    expect(dsn).toContain('(place B0 20000 -50000 back 180)');
    expect(dsn).toContain('(place B90 40000 -50000 back 270)');
    expect(dsn).toContain('(place B15 60000 -50000 back 195)');
    expect(board.components.map(({ image }) => image)).toEqual(['Test:Every_Pad', 'Test:Every_Pad', 'Test:Every_Pad', 'Test:Every_Pad::1', 'Test:Every_Pad::1', 'Test:Every_Pad::1']);
  });

  it('writes µm with resolution 10, KiCad\'s default class and via, and the board rectangle as the boundary', () => {
    expect(dsn).toContain('(resolution um 10)');
    expect(board.layers.map(({ name }) => name)).toEqual(['F.Cu', 'B.Cu']);
    expect(board.classes).toEqual([{ name: 'kicad_default', width: 2000, clearance: 2000, via: 0, vias: [0] }]);
    expect(board.defaults).toEqual({ width: 2000, clearance: 2000, smdSmdClearance: 500 });
    expect(board.vias).toEqual([{ name: 'Via[0-1]_600:300_um', diameter: 6000, layers: [0, 1] }]);
    expect(board.nets.map(({ name }) => name)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    const outline = board.outline?.shape.skeleton;
    expect(outline?.kind === 'region' ? outline.rings.map(({ points }) => points.length) : null).toEqual([4]);
  });
});
