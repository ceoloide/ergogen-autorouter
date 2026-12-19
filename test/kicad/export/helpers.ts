import { expect } from 'vitest';
import type { Diagnostic } from '../../../src/dsn/diagnostics.js';
import { pointSkeletonDistance } from '../../../src/geom/distance.js';
import type { Point } from '../../../src/geom/point.js';
import type { Shape } from '../../../src/geom/shapes.js';
import { convertKicadPcb } from '../../../src/kicad/export.js';
import type { Board } from '../../../src/model/board.js';
import { loadBoard } from '../../../src/model/load.js';

/** A KiCad 10 board in the `names` dialect, with `body` after its layers. Two copper layers unless `layers` is given. */
export function kicadBoard(body: string, layers = '(0 "F.Cu" signal) (2 "B.Cu" signal)'): string {
  return `(kicad_pcb (version 20260206) (generator "pcbnew")
  (layers ${layers} (25 "Edge.Cuts" user) (13 "F.Paste" user) (1 "F.Mask" user))
  ${body}
)
`;
}

/** A footprint with the given placement, reference and content. */
export function footprint(ref: string, at: string, body: string, side: 'F' | 'B' = 'F'): string {
  return `(footprint "Test:Part" (layer "${side}.Cu") (at ${at}) (property "Reference" "${ref}" (at 0 0) (layer "${side}.SilkS")) ${body})`;
}

/** Converts a board that must convert, and reads the DSN back as `loadBoard` does. */
export function exported(text: string): { dsn: string; board: Board; diagnostics: Diagnostic[] } {
  const { dsn, diagnostics } = convertKicadPcb(text);
  if (dsn === undefined) throw new Error(`no DSN: ${diagnostics.map(({ code, message }) => `${code}: ${message}`).join('; ')}`);
  return { dsn, board: loadBoard(dsn).board, diagnostics };
}

/** The codes of the diagnostics of a board that must not convert. */
export function errorCodes(text: string): string[] {
  const { dsn, diagnostics } = convertKicadPcb(text);
  expect(dsn).toBeUndefined();
  return diagnostics.filter(({ severity }) => severity === 'error').map(({ code }) => code);
}

/** The codes of the warnings of a board that must convert. */
export function warningCodes(text: string): string[] {
  return exported(text).diagnostics.map(({ code }) => code);
}

export function padOf(board: Board, ref: string, pin: string): Board['pads'][number] {
  const pad = board.pads.find((candidate) => candidate.ref === ref && candidate.pin === pin);
  if (pad === undefined) throw new Error(`no pad ${ref}-${pin}`);
  return pad;
}

/** The spacing of boundary samples, in units: 0.5 µm. Every vertex is a sample. */
const STEP = 5;

/** Points on the boundary of a shape, at most `STEP` apart. */
export function boundaryOf({ skeleton, radius }: Shape): Point[] {
  const along = (a: Point, b: Point): Point[] => {
    const count = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / STEP));
    return Array.from({ length: count }, (_, index) => ({ x: a.x + ((b.x - a.x) * index) / count, y: a.y + ((b.y - a.y) * index) / count }));
  };
  const around = (center: Point, from: number, to: number): Point[] => {
    const count = Math.max(8, Math.ceil(((to - from) * radius) / STEP));
    return Array.from({ length: count + 1 }, (_, index) => {
      const angle = from + ((to - from) * index) / count;
      return { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) };
    });
  };
  switch (skeleton.kind) {
    case 'point':
      return around(skeleton.at, 0, 2 * Math.PI);
    case 'segment': {
      const { a, b } = skeleton;
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const normal = { x: -Math.sin(angle) * radius, y: Math.cos(angle) * radius };
      const shift = (p: Point, sign: number): Point => ({ x: p.x + sign * normal.x, y: p.y + sign * normal.y });
      return [
        ...along(shift(a, 1), shift(b, 1)),
        ...around(b, angle - Math.PI / 2, angle + Math.PI / 2),
        ...along(shift(b, -1), shift(a, -1)),
        ...around(a, angle + Math.PI / 2, angle + (3 * Math.PI) / 2),
      ];
    }
    case 'region': {
      const edges = skeleton.rings.flatMap(({ points }) => points.map((point, index) => [point, points[(index + 1) % points.length] ?? point] as const));
      // Inflated, the boundary lies on the capsules of the edges; their other points are inside the shape.
      if (radius > 0) return edges.flatMap(([a, b]) => boundaryOf({ skeleton: { kind: 'segment', a, b }, radius }));
      return edges.flatMap(([a, b]) => along(a, b));
    }
  }
}

/** The distance from p to the union of the shapes: 0 inside one. */
export function distanceTo(p: Point, shapes: readonly Shape[]): number {
  let nearest = Infinity;
  for (const { skeleton, radius } of shapes) nearest = Math.min(nearest, Math.max(0, pointSkeletonDistance(p, skeleton) - radius));
  return nearest;
}

/**
 * The largest distance from a sampled boundary point of either union to the other union: the Hausdorff distance of
 * the two point sets, for shapes without holes. `expectedBoundary` samples the boundary of `expected`.
 */
export function hausdorff(actual: readonly Shape[], expected: readonly Shape[], expectedBoundary: readonly Point[]): number {
  let farthest = 0;
  for (const p of actual.flatMap(boundaryOf)) farthest = Math.max(farthest, distanceTo(p, expected));
  for (const p of expectedBoundary) farthest = Math.max(farthest, distanceTo(p, actual));
  return farthest;
}
