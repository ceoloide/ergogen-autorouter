import type { Board, NetId } from '../model/board.js';
import { createPrng } from './prng.js';

/** The seed that leaves ties in the order of the net ids. */
export const DEFAULT_SEED = 1;

/**
 * The order in which to route the nets: by pin count, then by the half-perimeter of the box around the pad centres,
 * then by id. Any other seed than `DEFAULT_SEED` puts the nets that only the id tells apart in an order of its own.
 */
export function netOrder(board: Board, nets: readonly NetId[], seed: number): NetId[] {
  const ordered = nets.map((net) => ({ net, ...sizeOf(board, net) })).sort((a, b) => a.net - b.net);
  if (seed !== DEFAULT_SEED) shuffle(ordered, createPrng(seed));
  // The sort is stable, so it keeps the order of ties.
  return ordered.sort((a, b) => a.pins - b.pins || a.halfPerimeter - b.halfPerimeter).map(({ net }) => net);
}

function sizeOf({ nets, pads }: Board, net: NetId): { pins: number; halfPerimeter: number } {
  const centers = (nets[net]?.pads ?? []).flatMap((id) => pads[id]?.center ?? []);
  const extent = (values: readonly number[]): number =>
    values.reduce((max, value) => Math.max(max, value), -Infinity) - values.reduce((min, value) => Math.min(min, value), Infinity);
  return {
    pins: centers.length,
    halfPerimeter: centers.length === 0 ? 0 : extent(centers.map(({ x }) => x)) + extent(centers.map(({ y }) => y)),
  };
}

function shuffle<T>(items: T[], random: (bound: number) => number): void {
  for (let end = items.length; end > 1; end--) items.push(...items.splice(random(end), 1));
}
