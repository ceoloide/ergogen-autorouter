import { describe, expect, it } from 'vitest';
import type { RouterContext } from '../../../src/router/context.js';
import { type CostModel, type SearchRequest, type SearchResult, findPath, searchPath } from '../../../src/router/search.js';
import { contextOf, endpointsOf, netNamed, padNamed } from '../../fixtures/router/search/boards.js';

// One net of two pads in the corners of an empty layer of 60 by 60 mm. A step costs 4 times its base, so the estimate is far too low and the
// search expands most of the lattice: it yields many times before it ends.
const board = `(pcb empty (resolution um 10) (unit um)
  (structure (layer F (type signal)) (boundary (path pcb 0 0 0 60000 0 60000 60000 0 60000 0 0)) (via V) (rule (width 250) (clearance 250)))
  (placement (component I (place J 0 0 front 0)))
  (library (image I (pin P 1 1000 1000) (pin P 2 59000 59000)) (padstack P (shape (circle F 400))) (padstack V (shape (circle F 600))))
  (network (net A (pins J-1 J-2))) (wiring))`;

const SLOW: CostModel = { via: 200, step: (base) => 4 * base };

/** From one pad to the other. */
function across(context: RouterContext): SearchRequest {
  const { lattice } = context;
  return {
    net: netNamed(context.board, 'A'),
    sources: endpointsOf(context, padNamed(context.board, '1').id),
    targets: endpointsOf(context, padNamed(context.board, '2').id),
    window: { ix0: lattice.ix0, iy0: lattice.iy0, ix1: lattice.ix0 + lattice.nx - 1, iy1: lattice.iy0 + lattice.ny - 1 },
    maxExpansions: Infinity,
  };
}

/** Runs a search until it yields for the first time. */
function suspended(context: RouterContext): Generator<void, SearchResult> {
  const search = searchPath(context, across(context), SLOW);
  expect(search.next().done).toBe(false);
  return search;
}

describe('the scratch of a context', () => {
  const context = contextOf(board);
  const expected = findPath(context, across(context), SLOW);

  it('is held by one search at a time', () => {
    expect(expected.connection).not.toBeNull();
    const first = suspended(context);
    expect(context.scratch.inUse).toBe(true);
    expect(() => findPath(context, across(context), SLOW)).toThrow(Error);
    // The search that was refused has not touched the scratch: the first one ends as if alone.
    let next = first.next();
    while (next.done !== true) next = first.next();
    expect(next.value).toEqual(expected);
    expect(context.scratch.inUse).toBe(false);
  });

  it('is given back by a search that is stopped early', () => {
    const search = suspended(context);
    search.return({ connection: null, expansions: 0 });
    expect(context.scratch.inUse).toBe(false);
    expect(findPath(context, across(context), SLOW)).toEqual(expected);
  });

  it('is given back by a search that is aborted', () => {
    const search = suspended(context);
    const abort = new DOMException('stopped', 'AbortError');
    expect(() => search.throw(abort)).toThrow(abort);
    expect(context.scratch.inUse).toBe(false);
    expect(findPath(context, across(context), SLOW)).toEqual(expected);
  });

  it('is given back by a search that throws', () => {
    const request = { ...across(context), net: 99 };
    expect(() => findPath(context, request, SLOW)).toThrow(RangeError);
    expect(context.scratch.inUse).toBe(false);
  });
});
