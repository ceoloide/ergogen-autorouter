import { describe, expect, it } from 'vitest';
import { cross, dot, orient, sqDist, type Point } from '../../src/geom/point.js';
import { MAX_COORD } from '../../src/geom/units.js';

const LIMIT = MAX_COORD - 1;

/** Points with coordinates in ±LIMIT from a fixed Lehmer sequence. */
function randomPoints(count: number): Point[] {
  let state = 20261216;
  const coordinate = (): number => {
    state = (state * 48271) % 2147483647;
    return (state % (2 * LIMIT + 1)) - LIMIT;
  };
  return Array.from({ length: count }, () => ({ x: coordinate(), y: coordinate() }));
}

function expectExact(a: Point, b: Point, c: Point): void {
  const ux = BigInt(b.x) - BigInt(a.x);
  const uy = BigInt(b.y) - BigInt(a.y);
  const vx = BigInt(c.x) - BigInt(a.x);
  const vy = BigInt(c.y) - BigInt(a.y);
  const area = ux * vy - uy * vx;
  const label = JSON.stringify([a, b, c]);
  expect(BigInt(cross(a, b, c)), label).toBe(area);
  expect(BigInt(dot(a, b, c)), label).toBe(ux * vx + uy * vy);
  expect(orient(a, b, c), label).toBe(area > 0n ? 1 : area < 0n ? -1 : 0);
  expect(BigInt(sqDist(a, b)), label).toBe(ux * ux + uy * uy);
}

describe('exact primitives', () => {
  it('follow the documented signs', () => {
    const a = { x: 1, y: 1 };
    const b = { x: 4, y: 1 };
    const c = { x: 3, y: 5 };
    expect(cross(a, b, c)).toBe(12);
    expect(dot(a, b, c)).toBe(6);
    expect(orient(a, b, c)).toBe(1);
    expect(orient(a, c, b)).toBe(-1);
    expect(orient(a, b, { x: 100, y: 1 })).toBe(0);
    expect(sqDist(a, c)).toBe(20);
  });

  it('equal a BigInt reference on random points', () => {
    const points = randomPoints(6000);
    for (let i = 0; i + 2 < points.length; i += 3) {
      const [a, b, c] = points.slice(i, i + 3);
      if (a !== undefined && b !== undefined && c !== undefined) expectExact(a, b, c);
    }
    expect.assertions(2000 * 4);
  });

  it('equal a BigInt reference on every triple of extreme points', () => {
    const values = [-LIMIT, 1 - LIMIT, 0, LIMIT - 1, LIMIT];
    const points = values.flatMap((x) => values.map((y) => ({ x, y })));
    for (const a of points) for (const b of points) for (const c of points) expectExact(a, b, c);
  });
});
