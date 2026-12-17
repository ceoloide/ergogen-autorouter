import { describe, expect, it } from 'vitest';
import { bbox, capsule, circle, region, type Ring } from '../../src/geom/shapes.js';

const triangle: Ring = { points: [{ x: -4, y: 1 }, { x: 10, y: -3 }, { x: 2, y: 8 }] };
const farTriangle: Ring = { points: [{ x: 20, y: 0 }, { x: 25, y: 0 }, { x: 20, y: 30 }] };

describe('constructors', () => {
  it('make a point, a segment and a region skeleton', () => {
    const a = { x: 1, y: 2 };
    const b = { x: 1, y: 5 };
    expect(circle(a, 2.5)).toEqual({ skeleton: { kind: 'point', at: a }, radius: 2.5 });
    expect(capsule(a, b, 2.5)).toEqual({ skeleton: { kind: 'segment', a, b }, radius: 2.5 });
    expect(region([triangle])).toEqual({ skeleton: { kind: 'region', rings: [triangle], inverted: false }, radius: 0 });
    expect(region([triangle], true)).toEqual({ skeleton: { kind: 'region', rings: [triangle], inverted: true }, radius: 0 });
  });

  it('make a circle of a capsule with equal ends', () => {
    expect(capsule({ x: 3, y: 4 }, { x: 3, y: 4 }, 7)).toEqual(circle({ x: 3, y: 4 }, 7));
  });
});

describe('bbox', () => {
  it('includes the radius', () => {
    expect(bbox(circle({ x: 3, y: -4 }, 2.5))).toEqual({ minX: 0.5, minY: -6.5, maxX: 5.5, maxY: -1.5 });
    expect(bbox(capsule({ x: 10, y: -4 }, { x: 3, y: 6 }, 1))).toEqual({ minX: 2, minY: -5, maxX: 11, maxY: 7 });
  });

  it('spans every ring of a region', () => {
    expect(bbox(region([triangle]))).toEqual({ minX: -4, minY: -3, maxX: 10, maxY: 8 });
    expect(bbox(region([triangle, farTriangle]))).toEqual({ minX: -4, minY: -3, maxX: 25, maxY: 30 });
  });

  it('is infinite for an inverted region', () => {
    expect(bbox(region([triangle], true))).toEqual({ minX: -Infinity, minY: -Infinity, maxX: Infinity, maxY: Infinity });
  });
});
