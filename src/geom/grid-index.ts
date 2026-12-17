import type { BBox } from './shapes.js';

export interface GridIndex {
  /**
   * Visits the index of every box that intersects `box`, touching included, once each. The order depends
   * only on the build input and `box`. `visit` may query the index again.
   */
  query(box: BBox, visit: (item: number) => void): void;
}

/** Every read of a typed array goes through this, so an index that is out of bounds cannot go unnoticed. */
function read(array: Float64Array | Int32Array, index: number): number {
  const value = array[index];
  if (value === undefined) throw new RangeError(`index ${index} is out of bounds`);
  return value;
}

/**
 * Builds a static index over `boxes` with square cells of `cellSize` units. Memory grows with the number
 * of cells in the common bounding box of the finite boxes.
 */
export function buildGridIndex(boxes: readonly BBox[], cellSize: number): GridIndex {
  const bounds = new Float64Array(4 * boxes.length);
  const minX = (item: number): number => read(bounds, 4 * item);
  const minY = (item: number): number => read(bounds, 4 * item + 1);
  const maxX = (item: number): number => read(bounds, 4 * item + 2);
  const maxY = (item: number): number => read(bounds, 4 * item + 3);

  const finite: number[] = [];
  const infinite: number[] = [];
  let left = Infinity;
  let bottom = Infinity;
  let right = -Infinity;
  let top = -Infinity;
  boxes.forEach((box, item) => {
    const sides = [box.minX, box.minY, box.maxX, box.maxY];
    bounds.set(sides, 4 * item);
    if (!sides.every(Number.isFinite)) {
      infinite.push(item);
      return;
    }
    finite.push(item);
    left = Math.min(left, box.minX);
    bottom = Math.min(bottom, box.minY);
    right = Math.max(right, box.maxX);
    top = Math.max(top, box.maxY);
  });

  const columnOf = (x: number): number => Math.floor((x - left) / cellSize);
  const rowOf = (y: number): number => Math.floor((y - bottom) / cellSize);
  // 0 without finite boxes, when the extent is -Infinity.
  const columns = Math.max(0, columnOf(right) + 1);
  const rows = Math.max(0, rowOf(top) + 1);

  const forEachCell = (item: number, visit: (cell: number) => void): void => {
    for (let row = rowOf(minY(item)); row <= rowOf(maxY(item)); row++) {
      for (let column = columnOf(minX(item)); column <= columnOf(maxX(item)); column++) visit(row * columns + column);
    }
  };

  // The items of cell c are cellItems[starts[c]] up to, not including, cellItems[starts[c + 1]].
  const starts = new Int32Array(columns * rows + 1);
  for (const item of finite) {
    forEachCell(item, (cell) => {
      starts[cell + 1] = read(starts, cell + 1) + 1;
    });
  }
  for (let cell = 0; cell < columns * rows; cell++) starts[cell + 1] = read(starts, cell) + read(starts, cell + 1);
  const cellItems = new Int32Array(read(starts, columns * rows));
  const next = starts.slice();
  for (const item of finite) {
    forEachCell(item, (cell) => {
      const slot = read(next, cell);
      cellItems[slot] = item;
      next[cell] = slot + 1;
    });
  }

  const hits = (item: number, box: BBox): boolean =>
    minX(item) <= box.maxX && maxX(item) >= box.minX && minY(item) <= box.maxY && maxY(item) >= box.minY;

  return {
    query(box, visit) {
      for (const item of infinite) if (hits(item, box)) visit(item);
      const lastRow = Math.min(rows - 1, rowOf(box.maxY));
      const lastColumn = Math.min(columns - 1, columnOf(box.maxX));
      for (let row = Math.max(0, rowOf(box.minY)); row <= lastRow; row++) {
        for (let column = Math.max(0, columnOf(box.minX)); column <= lastColumn; column++) {
          const cell = row * columns + column;
          const end = read(starts, cell + 1);
          for (let slot = read(starts, cell); slot < end; slot++) {
            const item = read(cellItems, slot);
            // An item in several cells is visited in the one that holds the lower left corner of the overlap.
            // Unlike a "visited" mark, this needs no state that a nested query could overwrite.
            if (
              hits(item, box) &&
              columnOf(Math.max(minX(item), box.minX)) === column &&
              rowOf(Math.max(minY(item), box.minY)) === row
            ) {
              visit(item);
            }
          }
        }
      }
    },
  };
}
