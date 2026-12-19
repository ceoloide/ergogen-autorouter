import { describe, expect, it } from 'vitest';
import type { LayerId } from '../../src/model/board.js';
import type { Axis, RouterContext } from '../../src/router/context.js';
import { columnOf } from '../../src/router/lattice.js';
import { CROSS_AXIS, type CostModel, type Endpoint, HARD_BLOCK, type SearchRequest, VIA_COST, findPath } from '../../src/router/search.js';
import { contextOf, endpointsOf, netNamed, padNamed } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const ORTHOGONAL = 10;
const DIAGONAL = 14;

/** A board of the search tests, with these preferred axes by layer slot. */
function directed(name: string, axes: readonly (Axis | undefined)[]): RouterContext {
  const context = contextOf(readFixture(`router/search/${name}.dsn`));
  const directions = new Map<LayerId, Axis>();
  axes.forEach((axis, slot) => {
    const layer = context.lattice.layers[slot];
    if (axis !== undefined && layer !== undefined) directions.set(layer, axis);
  });
  return { ...context, directions };
}

const crossing = (...axes: (Axis | undefined)[]): RouterContext => directed('crossing', axes);

const everywhere = ({ lattice: { ix0, iy0, nx, ny } }: RouterContext): SearchRequest['window'] => ({ ix0, iy0, ix1: ix0 + nx - 1, iy1: iy0 + ny - 1 });

/** From one lattice node to another, on these layer slots. */
function request(context: RouterContext, [fromX, fromY]: [number, number], [toX, toY]: [number, number], slots = [0, 1]): SearchRequest {
  const at = (ix: number, iy: number): Endpoint[] => slots.map((layerSlot) => ({ kind: 'node', layerSlot, column: columnOf(context.lattice, ix, iy) }));
  return { net: netNamed(context.board, 'A'), sources: at(fromX, fromY), targets: at(toX, toY), window: everywhere(context), maxExpansions: Infinity };
}

/** The layer slots of the path. */
function slotsOf(context: RouterContext, search: SearchRequest): number[] {
  const { connection } = findPath(context, search, HARD_BLOCK);
  if (connection === null) throw new Error('there must be a path');
  return [...new Set(connection.steps.map(({ layerSlot }) => layerSlot))];
}

/** Every base cost that the search hands to `cost.step`, in the order of the calls. */
function basesSeen(context: RouterContext, search: SearchRequest): number[] {
  const bases: number[] = [];
  const spy: CostModel = { via: VIA_COST, step: (base, occupancy, history) => (bases.push(base), HARD_BLOCK.step(base, occupancy, history)) };
  findPath(context, search, spy);
  return bases;
}

describe('preferred routing directions', () => {
  it('cost half an axis step more per lattice step across the axis', () => {
    expect(CROSS_AXIS).toBe(5);
  });

  it.each<[Axis | undefined, number[]]>([
    [undefined, [ORTHOGONAL, DIAGONAL, VIA_COST]],
    ['horizontal', [ORTHOGONAL, ORTHOGONAL + CROSS_AXIS, DIAGONAL + CROSS_AXIS, VIA_COST]],
    ['vertical', [ORTHOGONAL, ORTHOGONAL + CROSS_AXIS, DIAGONAL + CROSS_AXIS, VIA_COST]],
  ])('add the surcharge to the base of a move before cost.step, on both layers %s; a via costs its base', (axis, bases) => {
    const context = crossing(axis, axis);
    const search = request(context, [20, -50], [80, -20], [0]);
    expect([...new Set(basesSeen(context, search))].sort((a, b) => a - b)).toEqual(bases);
  });

  it('leave the cost of a source alone', () => {
    const context = crossing('vertical', 'horizontal');
    expect(basesSeen(context, request(context, [20, -50], [80, -20])).slice(0, 2)).toEqual([ORTHOGONAL, ORTHOGONAL]);
  });

  it('leave the cost of an entry segment alone', () => {
    const plain = directed('necked', []);
    const both = directed('necked', ['horizontal', 'vertical']);
    const [from, to] = [padNamed(plain.board, 'a1'), padNamed(plain.board, 'a2')];
    const search = (context: RouterContext): SearchRequest => ({
      net: from.net ?? -1,
      sources: endpointsOf(context, from.id),
      targets: endpointsOf(context, to.id),
      window: everywhere(context),
      maxExpansions: Infinity,
    });
    // The search prices every entry segment before it takes a step.
    const entries = [...search(plain).sources, ...search(plain).targets].filter(({ kind }) => kind === 'entry').length;
    expect(entries).toBeGreaterThan(0);
    expect(basesSeen(both, search(both)).slice(0, entries)).toEqual(basesSeen(plain, search(plain)).slice(0, entries));
  });

  it.each<[string, [number, number], [number, number], number]>([
    ['a vertical run', [30, -80], [32, -20], 1],
    ['a horizontal run', [20, -50], [80, -47], 0],
  ])('put %s on the layer whose axis it follows, where the front would win a tie', (_run, from, to, slot) => {
    expect(slotsOf(crossing(), request(crossing(), from, to))).toEqual([0]);
    const context = crossing('horizontal', 'vertical');
    expect(slotsOf(context, request(context, from, to))).toEqual([slot]);
  });
});
