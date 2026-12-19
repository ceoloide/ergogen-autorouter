import { describe, expect, it } from 'vitest';
import { surfaceDistance } from '../../src/geom/creepage.js';
import { gap } from '../../src/geom/distance.js';
import type { Point } from '../../src/geom/point.js';
import { type Ring, type Shape, capsule, circle, region } from '../../src/geom/shapes.js';
import { EPS } from '../../src/geom/units.js';

const rect = (minX: number, minY: number, maxX: number, maxY: number): Ring => ({
  points: [
    { x: minX, y: minY },
    { x: maxX, y: minY },
    { x: maxX, y: maxY },
    { x: minX, y: maxY },
  ],
});
const length = (...points: readonly Point[]): number =>
  points.slice(1).reduce((sum, to, index) => {
    const from = points[index] ?? to;
    return sum + Math.sqrt((to.x - from.x) ** 2 + (to.y - from.y) ** 2);
  }, 0);

let state = 7;
const random = (bound: number): number => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return Math.floor((state / 2 ** 32) * bound);
};
const randomShape = (): Shape => {
  const at = { x: random(20000) - 10000, y: random(20000) - 10000 };
  switch (random(3)) {
    case 0:
      return circle(at, random(1000));
    case 1:
      return capsule(at, { x: at.x + random(4000) - 2000, y: at.y + random(4000) - 2000 }, random(1000));
    default:
      return region([rect(at.x, at.y, at.x + 1 + random(3000), at.y + 1 + random(3000))]);
  }
};

// A slot 200 wide from y = 0 up to y = 11000, between the pads A at (-3000, 4000) and B at (3200, 4000), each of
// radius 500. Around the lower end, the centres are 5000 + 200 + 5000 apart.
const SLOT = rect(0, 0, 200, 11000);
const A = circle({ x: -3000, y: 4000 }, 500);
const B = circle({ x: 3200, y: 4000 }, 500);

describe('surfaceDistance', () => {
  it('is the gap without a barrier, on random shapes', () => {
    for (let run = 0; run < 300; run++) {
      const a = randomShape();
      const b = randomShape();
      expect(surfaceDistance(a, b, [], Infinity)).toBe(gap(a, b));
      expect(surfaceDistance(a, b, [rect(50000, 50000, 50200, 60000)], Infinity)).toBe(gap(a, b));
    }
  });

  it('is the gap when the straight path passes beside the slot', () => {
    const below = circle({ x: 3200, y: -6000 }, 500);
    expect(surfaceDistance(A, below, [SLOT], Infinity)).toBe(gap(A, below));
  });

  it('is the shortest path around the end of a milled slot', () => {
    expect(gap(A, B)).toBe(5200);
    expect(surfaceDistance(A, B, [SLOT], Infinity)).toBeCloseTo(10200 - 1000, 9);
    // A shorter slot: around its upper end instead.
    const short = rect(0, 2000, 200, 20000);
    expect(surfaceDistance(A, B, [short], Infinity)).toBeCloseTo(2 * Math.sqrt(3000 ** 2 + 2000 ** 2) + 200 - 1000, 9);
  });

  it('goes around the slot to the nearest point of a wire, and runs along the slot', () => {
    // To the corner (0, 0), along the end of the slot to (200, 0), then to the nearest point of the wire: its end.
    const wire = capsule({ x: 3200, y: 4000 }, { x: 3200, y: 20000 }, 100);
    expect(surfaceDistance(A, wire, [SLOT], Infinity)).toBeCloseTo(5000 + 200 + 5000 - 600, 9);
    // A wire that reaches below the slot: on along the end of the slot to (3200, 0).
    const across = capsule({ x: 3200, y: -4000 }, { x: 3200, y: 4000 }, 100);
    expect(surfaceDistance(A, across, [SLOT], Infinity)).toBeCloseTo(5000 + 200 + 3000 - 600, 9);
  });

  it('measures from the copper of a polygon pad', () => {
    const pad = region([rect(-3500, 3500, -2500, 4500)]);
    // From the pad corner (-2500, 3500) to the slot corner (0, 0).
    expect(surfaceDistance(pad, B, [SLOT], Infinity)).toBeCloseTo(length({ x: -2500, y: 3500 }, { x: 0, y: 0 }) + 200 + 5000 - 500, 9);
  });

  it('finds the free stretch between parallel wires that a slot only partly separates', () => {
    const left = capsule({ x: -1000, y: 0 }, { x: -1000, y: 10000 }, 100);
    const right = capsule({ x: 1200, y: 0 }, { x: 1200, y: 10000 }, 100);
    // Two slots leave a gap from y = 3000 to y = 7000, beside neither end of the wires.
    expect(surfaceDistance(left, right, [rect(0, -20000, 200, 3000), rect(0, 7000, 200, 20000)], Infinity)).toBe(gap(left, right));
    // One long slot: around its upper end, from the upper ends of the wires.
    const long = rect(0, -20000, 200, 20000);
    expect(surfaceDistance(left, right, [long], Infinity)).toBeCloseTo(2 * Math.sqrt(1000 ** 2 + 10000 ** 2), 9);
    expect(surfaceDistance(left, right, [long], 5000)).toBeGreaterThanOrEqual(5000);
  });

  it('keeps inside the outline, around a notch', () => {
    const outline: Ring = {
      points: [
        { x: -10000, y: -10000 },
        { x: 10000, y: -10000 },
        { x: 10000, y: 10000 },
        { x: 200, y: 10000 },
        { x: 200, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 10000 },
        { x: -10000, y: 10000 },
      ],
    };
    expect(surfaceDistance(A, B, [outline], Infinity)).toBeCloseTo(10200 - 1000, 9);
  });

  it('goes around a slot inside the outline, past outline corners nearer to one shape', () => {
    // The outline corners (-25, ±26) behind A are nearer to A than the slot corners, but lead nowhere shorter.
    const a = circle({ x: 0, y: 0 }, 0);
    const b = circle({ x: 100, y: 0 }, 0);
    const barriers = [rect(-25, -26, 200, 25), rect(49, -9, 51, 9)];
    const expected = length({ x: 0, y: 0 }, { x: 49, y: 9 }, { x: 51, y: 9 }, { x: 100, y: 0 });
    expect(surfaceDistance(a, b, barriers, Infinity)).toBeCloseTo(expected, 9);
    expect(surfaceDistance(b, a, barriers, Infinity)).toBeCloseTo(expected, 9);
  });

  it('is Infinity when a barrier encloses one of the shapes', () => {
    expect(surfaceDistance(A, circle({ x: 100, y: 5000 }, 50), [SLOT], Infinity)).toBe(Infinity);
  });

  it('is exact below maxDistance, and at least maxDistance above it', () => {
    const exact = surfaceDistance(A, B, [SLOT], Infinity);
    expect(surfaceDistance(A, B, [SLOT], exact + EPS)).toBeCloseTo(exact, 9);
    expect(surfaceDistance(A, B, [SLOT], 9000)).toBeGreaterThanOrEqual(9000);
    expect(surfaceDistance(A, B, [SLOT], 5000)).toBeGreaterThanOrEqual(5000);
  });

  it('is the shortest way around either end of a slot, on random pads', () => {
    for (let run = 0; run < 200; run++) {
      const x1 = random(2000);
      const x2 = x1 + 1 + random(500);
      const y1 = random(2000);
      const y2 = y1 + 2000 + random(8000);
      const pa = { x: x1 - 1 - random(5000), y: y1 + 1 + random(y2 - y1 - 1) };
      const pb = { x: x2 + 1 + random(5000), y: y1 + 1 + random(y2 - y1 - 1) };
      const ra = random(Math.min(x1 - pa.x, 500));
      const rb = random(Math.min(pb.x - x2, 500));
      const ends = [y1, y2].map((y) => length(pa, { x: x1, y }, { x: x2, y }, pb));
      const expected = Math.min(...ends) - ra - rb;
      const found = surfaceDistance(circle(pa, ra), circle(pb, rb), [rect(x1, y1, x2, y2)], Infinity);
      expect(Math.abs(found - expected)).toBeLessThan(EPS);
      expect(found).toBeGreaterThanOrEqual(gap(circle(pa, ra), circle(pb, rb)));
    }
  });

  it('is symmetric and never below the gap, on random shapes and slots', () => {
    for (let run = 0; run < 200; run++) {
      const a = randomShape();
      const b = randomShape();
      const x = random(20000) - 10000;
      const y = random(20000) - 10000;
      const slot = rect(x, y, x + 1 + random(400), y + 1 + random(8000));
      // The copper must not overlap a barrier.
      if (gap(a, region([slot])) <= 0 || gap(b, region([slot])) <= 0) continue;
      const ab = surfaceDistance(a, b, [slot], Infinity);
      const ba = surfaceDistance(b, a, [slot], Infinity);
      if (ab === Infinity || ba === Infinity) {
        expect(ab).toBe(ba);
        continue;
      }
      expect(Math.abs(ab - ba)).toBeLessThan(EPS);
      expect(ab).toBeGreaterThanOrEqual(gap(a, b) - EPS);
    }
  });

  it('is symmetric and exact below maxDistance, inside an outline with two slots', () => {
    const outline = rect(-12000, -12000, 12000, 12000);
    const slot = (): Ring => {
      const x = random(20000) - 10000;
      const y = random(20000) - 10000;
      return random(2) === 0 ? rect(x, y, x + 1 + random(400), y + 1 + random(8000)) : rect(x, y, x + 1 + random(8000), y + 1 + random(400));
    };
    let checked = 0;
    for (let run = 0; run < 300; run++) {
      const a = randomShape();
      const b = randomShape();
      const first = slot();
      const second = slot();
      // The slots must not overlap, nor the copper a barrier.
      if (gap(region([first]), region([second])) <= 0) continue;
      const walls = [region([outline], true), region([first]), region([second])];
      if ([a, b].some((shape) => walls.some((wall) => gap(shape, wall) <= 0))) continue;
      const barriers = [outline, first, second];
      const ab = surfaceDistance(a, b, barriers, Infinity);
      const ba = surfaceDistance(b, a, barriers, Infinity);
      if (ab === Infinity || ba === Infinity) {
        expect(ab).toBe(ba);
        continue;
      }
      checked++;
      expect(Math.abs(ab - ba)).toBeLessThan(EPS);
      expect(ab).toBeGreaterThanOrEqual(gap(a, b) - EPS);
      expect(Math.abs(surfaceDistance(a, b, barriers, ab + EPS) - ab)).toBeLessThan(EPS);
    }
    expect(checked).toBeGreaterThan(100);
  });
});
