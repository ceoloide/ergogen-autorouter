import type { Board, NetId } from '../model/board.js';
import { createPrng } from './prng.js';

/** The seed that leaves ties in the order of the net ids. */
export const DEFAULT_SEED = 1;

/**
 * The order in which to route the nets: by pin count, then by the half-perimeter of the box around the pad centres,
 * then by id. Any other seed than `DEFAULT_SEED` puts the nets that only the id tells apart in an order of its own.
 *
 * The nets of differential pairs, positive and negative, come before all others, each pair together, in the order of
 * the first of its nets. A pair of which only one net is in `nets` is that net alone.
 */
export function netOrder(board: Board, nets: readonly NetId[], seed: number, pairs: readonly (readonly [NetId, NetId])[] = []): NetId[] {
  const ordered = nets.map((net) => ({ net, ...sizeOf(board, net) })).sort((a, b) => a.net - b.net);
  if (seed !== DEFAULT_SEED) shuffle(ordered, createPrng(seed));
  // The sort is stable, so it keeps the order of ties.
  const order = ordered.sort((a, b) => a.pins - b.pins || a.halfPerimeter - b.halfPerimeter).map(({ net }) => net);
  if (pairs.length === 0) return order;
  const included = new Set(order);
  const pairOf = new Map(pairs.flatMap((pair) => pair.map((net) => [net, pair] as const)));
  const first = new Set(order.flatMap((net) => [pairOf.get(net) ?? []]).flatMap((pair) => pair.filter((net) => included.has(net))));
  return [...first, ...order.filter((net) => !first.has(net))];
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
