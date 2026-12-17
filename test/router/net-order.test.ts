import { describe, expect, it } from 'vitest';
import type { Board } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { DEFAULT_SEED, netOrder } from '../../src/router/net-order.js';
import { createPrng } from '../../src/router/prng.js';
import { netNamed } from '../fixtures/router/search/boards.js';

/** A board on which every net has its pins at the given places, in mm. */
function boardOf(nets: Readonly<Record<string, readonly (readonly [number, number])[]>>): Board {
  const pins = Object.entries(nets).flatMap(([name, places]) => places.map(([x, y], index) => ({ name, pin: `${name}${index}`, x: x * 1000, y: y * 1000 })));
  return loadBoard(`(pcb order (resolution um 10) (unit um)
    (structure (layer F (type signal)) (boundary (path pcb 0 -1000 -1000 99000 -1000 99000 99000 -1000 99000 -1000 -1000)) (via V) (rule (width 200) (clearance 200)))
    (placement (component I (place J 0 0 front 0)))
    (library (image I ${pins.map(({ pin, x, y }) => `(pin P ${pin} ${x} ${y})`).join(' ')}) (padstack P (shape (circle F 400))) (padstack V (shape (circle F 400))))
    (network ${Object.keys(nets).map((name) => `(net ${name} (pins ${pins.filter((pin) => pin.name === name).map(({ pin }) => `J-${pin}`).join(' ')}))`).join(' ')})
    (wiring))`).board;
}

const names = (board: Board, order: readonly number[]): string[] => order.map((net) => board.nets[net]?.name ?? '');
const idsOf = ({ nets }: Board): number[] => nets.map(({ id }) => id);

describe('the order of the nets', () => {
  const board = boardOf({
    three: [[0, 0], [1, 0], [2, 0]],
    long: [[0, 5], [9, 5]],
    bent: [[0, 10], [3, 14]],
    short: [[0, 20], [1, 20]],
    straight: [[0, 25], [7, 25]],
  });

  it('is by pin count, then by the half-perimeter of the pads, then by id', () => {
    expect(netNamed(board, 'bent')).toBeLessThan(netNamed(board, 'straight'));
    expect(names(board, netOrder(board, idsOf(board), DEFAULT_SEED))).toEqual(['short', 'bent', 'straight', 'long', 'three']);
  });

  it('does not depend on the order of the list, and has only the nets of the list', () => {
    expect(netOrder(board, idsOf(board).reverse(), DEFAULT_SEED)).toEqual(netOrder(board, idsOf(board), DEFAULT_SEED));
    expect(names(board, netOrder(board, [netNamed(board, 'three'), netNamed(board, 'long')], 7))).toEqual(['long', 'three']);
    expect(netOrder(board, [], 7)).toEqual([]);
  });

  it('changes with the seed among ties only', () => {
    const ties = boardOf({
      far: [[0, 0], [50, 0]],
      ...Object.fromEntries(Array.from({ length: 12 }, (_, row) => [`tie${row}`, [[0, row + 1], [4, row + 1]] as const])),
      near: [[0, 20], [1, 20]],
    });
    const orders = Array.from({ length: 20 }, (_, seed) => names(ties, netOrder(ties, idsOf(ties), seed)));
    for (const order of orders) {
      expect([order[0], order.at(-1)]).toEqual(['near', 'far']);
      expect([...order].sort()).toEqual(ties.nets.map(({ name }) => name).sort());
    }
    expect(new Set(orders.map(String)).size).toBe(orders.length);
    expect(orders[DEFAULT_SEED]?.slice(1, -1)).toEqual(Array.from({ length: 12 }, (_, row) => `tie${row}`));
    expect(names(ties, netOrder(ties, idsOf(ties).reverse(), 5))).toEqual(orders[5]);
  });
});

describe('the pseudo-random numbers', () => {
  const take = (seed: number, bound: number, count: number): number[] => {
    const random = createPrng(seed);
    return Array.from({ length: count }, () => random(bound));
  };

  it('depend on the seed only', () => {
    expect(take(1, 1000, 50)).toEqual(take(1, 1000, 50));
    expect(take(1, 1000, 50)).not.toEqual(take(2, 1000, 50));
  });

  it('are integers below the bound, and about equally often each', () => {
    const counts = new Map<number, number>();
    for (const value of take(3, 8, 8000)) counts.set(value, (counts.get(value) ?? 0) + 1);
    expect([...counts.keys()].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    for (const count of counts.values()) expect(Math.abs(count - 1000)).toBeLessThan(150);
    expect(take(0, 1, 20)).toEqual(Array.from({ length: 20 }, () => 0));
  });
});
