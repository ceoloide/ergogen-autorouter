import { describe, expect, it } from 'vitest';
import { buildGridIndex, type GridIndex } from '../../src/geom/grid-index.js';
import type { BBox } from '../../src/geom/shapes.js';

const EVERYWHERE: BBox = { minX: -Infinity, minY: -Infinity, maxX: Infinity, maxY: Infinity };

function visited(index: GridIndex, box: BBox): number[] {
  const items: number[] = [];
  index.query(box, (item) => items.push(item));
  return items;
}

function linearScan(boxes: readonly BBox[], q: BBox): number[] {
  return boxes.flatMap((b, item) =>
    b.minX <= q.maxX && b.maxX >= q.minX && b.minY <= q.maxY && b.maxY >= q.minY ? [item] : [],
  );
}

const ascending = (items: readonly number[]): number[] => [...items].sort((a, b) => a - b);

/** Boxes with corners in ±1000 that may end in .5, from a fixed Lehmer sequence. Every 10th is infinite. */
function randomBoxes(count: number, seed: number): BBox[] {
  let state = seed;
  const random = (bound: number): number => {
    state = (state * 48271) % 2147483647;
    return state % bound;
  };
  return Array.from({ length: count }, (_, i) => {
    if (i % 10 === 9) return i % 20 === 9 ? EVERYWHERE : { ...EVERYWHERE, minX: random(2000) - 1000 };
    const size = random(4) === 0 ? 1000 : 60;
    const minX = random(4000 - 2 * size) / 2 - 1000;
    const minY = random(4000 - 2 * size) / 2 - 1000;
    return { minX, minY, maxX: minX + random(2 * size) / 2, maxY: minY + random(2 * size) / 2 };
  });
}

describe('GridIndex', () => {
  it.each([7.5, 50, 333, 5000])('visits what a linear scan finds, each once, with cells of %d', (cellSize) => {
    const boxes = randomBoxes(300, 20261216);
    const index = buildGridIndex(boxes, cellSize);
    const queries = [...randomBoxes(200, 99), { minX: 5000, minY: 0, maxX: 6000, maxY: 10 }];
    for (const query of queries) {
      expect(ascending(visited(index, query)), JSON.stringify(query)).toEqual(linearScan(boxes, query));
    }
  });

  it('visits in the same order on every query and every build', () => {
    const boxes = randomBoxes(300, 4);
    const index = buildGridIndex(boxes, 50);
    const queries = randomBoxes(50, 5);
    const first = queries.map((query) => visited(index, query));
    const rebuilt = buildGridIndex(boxes, 50);
    queries.reverse();
    first.reverse();
    expect(queries.map((query) => visited(index, query))).toEqual(first);
    expect(queries.map((query) => visited(rebuilt, query))).toEqual(first);
  });

  it('allows a query inside a visit', () => {
    const boxes = randomBoxes(100, 6);
    const index = buildGridIndex(boxes, 50);
    const expected = visited(index, EVERYWHERE);
    const outer: number[] = [];
    index.query(EVERYWHERE, (item) => {
      outer.push(item);
      expect(visited(index, EVERYWHERE)).toEqual(expected);
    });
    expect(outer).toEqual(expected);
  });

  it('visits a box that only touches the query box', () => {
    const index = buildGridIndex([{ minX: 0, minY: 0, maxX: 10, maxY: 10 }], 10);
    expect(visited(index, { minX: 10, minY: 10, maxX: 20, maxY: 20 })).toEqual([0]);
    expect(visited(index, { minX: -5, minY: -5, maxX: 0, maxY: 0 })).toEqual([0]);
    expect(visited(index, { minX: 10.5, minY: 0, maxX: 20, maxY: 10 })).toEqual([]);
  });

  it('always visits infinite boxes, with or without finite ones', () => {
    const far = { minX: 1e6, minY: 1e6, maxX: 1e6, maxY: 1e6 };
    expect(visited(buildGridIndex([EVERYWHERE], 10), far)).toEqual([0]);
    expect(visited(buildGridIndex([{ minX: 0, minY: 0, maxX: 1, maxY: 1 }, EVERYWHERE], 10), far)).toEqual([1]);
    expect(visited(buildGridIndex([EVERYWHERE], 10), EVERYWHERE)).toEqual([0]);
  });

  it('is static: later changes to the input do not reach it', () => {
    const boxes = [{ minX: 0, minY: 0, maxX: 1, maxY: 1 }];
    const index = buildGridIndex(boxes, 10);
    boxes[0] = { minX: 50, minY: 50, maxX: 51, maxY: 51 };
    expect(visited(index, { minX: 0, minY: 0, maxX: 1, maxY: 1 })).toEqual([0]);
  });

  it('is empty without boxes', () => {
    expect(visited(buildGridIndex([], 10), EVERYWHERE)).toEqual([]);
  });
});
