import { describe, expect, it } from 'vitest';
import { EMPTY_WIRING, type NetConnectivity } from '../../src/model/board.js';
import type { RouterContext } from '../../src/router/context.js';
import { pointOf } from '../../src/router/lattice.js';
import { type RoutedConnection, toWiring } from '../../src/router/routed.js';
import { type Target, HARD_BLOCK, findPath } from '../../src/router/search.js';
import { type TreeSearch, fixedEndpoints, growTree } from '../../src/router/tree.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { contextOf, endpointsOf, netNamed, padNamed } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

/** A one-layer board of 40 by 20 mm. Net A has a pin at each of the places, in mm, in this order. */
const rowDsn = (places: readonly (readonly [number, number])[], { structure = '', wiring = '' } = {}): string => `(pcb row (resolution um 10) (unit um)
  (structure (layer F (type signal)) (boundary (path pcb 0 0 0 40000 0 40000 -20000 0 -20000 0 0)) ${structure} (via V) (rule (width 200) (clearance 200)))
  (placement (component I (place J 0 0 front 0)))
  (library (image I ${places.map(([x, y], index) => `(pin P p${index} ${x * 1000} ${y * 1000})`).join(' ')}) (padstack P (shape (circle F 800))) (padstack V (shape (circle F 600))))
  (network (net A (pins ${places.map((_, index) => `J-p${index}`).join(' ')}))) (wiring ${wiring}))`;

interface Made {
  readonly search: TreeSearch;
  readonly connection: RoutedConnection | null;
}

const connectivityOf = ({ board }: RouterContext, name: string): NetConnectivity => {
  const connectivity = netConnectivity(board, EMPTY_WIRING)[netNamed(board, name)];
  if (connectivity === undefined) throw new Error(`there is no net ${name}`);
  return connectivity;
};

/** Grows the tree of a net, and returns every search with its result. */
function grow(context: RouterContext, name: string): Made[] {
  const growth = growTree(context, fixedEndpoints(context), connectivityOf(context, name));
  const made: Made[] = [];
  for (let next = growth.next(); !next.done; ) {
    const { connection } = findPath(context, { ...next.value, maxExpansions: Infinity }, HARD_BLOCK);
    made.push({ search: next.value, connection });
    next = growth.next(connection);
  }
  return made;
}

const connectionsOf = (made: readonly Made[]): RoutedConnection[] => made.flatMap(({ connection }) => connection ?? []);
const keysOf = (endpoints: readonly Target[]): Set<string> => new Set(endpoints.map((endpoint) => JSON.stringify(endpoint)));

/** The names of the pads whose endpoints are all among `endpoints`. */
const padsIn = (context: RouterContext, endpoints: readonly Target[]): string[] => {
  const keys = keysOf(endpoints);
  return context.board.pads.filter(({ id }) => [...keysOf(endpointsOf(context, id))].every((key) => keys.has(key))).map(({ pin }) => pin);
};

/** The connections that are missing from a net with these connections. */
const unroutedWith = (context: RouterContext, name: string, connections: readonly RoutedConnection[]): number | undefined => {
  const net = netNamed(context.board, name);
  return netConnectivity(context.board, toWiring(context, [{ net, connections }]))[net]?.unrouted;
};

describe('the endpoints of the pads', () => {
  it.each(['router/route/tree', 'router/route/fine-pitch', 'router/access/own-copper', 'router/access/blocked-center'])('are the on-net nodes and the entry segments: %s', (name) => {
    const context = contextOf(readFixture(`${name}.dsn`));
    const endpoints = fixedEndpoints(context);
    expect(endpoints.pad).toHaveLength(context.board.pads.length);
    expect(endpoints.pad.flat().length).toBeGreaterThan(0);
    expect(endpoints.pad.map(keysOf)).toEqual(context.board.pads.map(({ id }) => keysOf(endpointsOf(context, id))));
  });
});

describe('a tree', () => {
  it('connects a net with as many connections as there are gaps', () => {
    const context = contextOf(readFixture('router/route/tree.dsn'));
    for (const { name, pads } of context.board.nets.filter((net) => net.pads.length > 1)) {
      const made = grow(context, name);
      expect(made.every(({ connection }) => connection !== null)).toBe(true);
      expect(made).toHaveLength(pads.length - 1);
      expect(unroutedWith(context, name, connectionsOf(made))).toBe(0);
    }
  });

  it('leads from the part with fewer pads to the part nearest to it', () => {
    // An input wire joins p0 and p1.
    const context = contextOf(rowDsn([[2, -10], [6, -10], [30, -10], [11, -10]], { wiring: '(wire (path F 200 2000 -10000 6000 -10000)(net A))' }));
    const [first, second, ...rest] = grow(context, 'A');
    expect(rest).toEqual([]);
    expect([padsIn(context, first?.search.sources ?? []), padsIn(context, first?.search.targets ?? [])]).toEqual([['p2'], ['p3']]);
    expect([padsIn(context, second?.search.sources ?? []).length, padsIn(context, second?.search.targets ?? []).length]).toEqual([2, 2]);
  });

  it('can be joined at any node of its connections', () => {
    // p2 is nearest to the middle of the wire from p0 to p1.
    const context = contextOf(rowDsn([[5, -5], [15, -5], [10, -16]]));
    const [first, second] = grow(context, 'A');
    expect(padsIn(context, second?.search.sources ?? [])).toEqual(['p2']);
    const end = second?.connection?.steps.at(-1);
    expect(first?.connection?.steps).toContainEqual(end);
    expect(pointOf(context.lattice, end?.column ?? -1).x).toBeGreaterThan(80_000);
    expect(pointOf(context.lattice, end?.column ?? -1).x).toBeLessThan(120_000);
    expect(unroutedWith(context, 'A', [first, second].flatMap((made) => made?.connection ?? []))).toBe(0);
  });

  it('can be searched from any node of its connections', () => {
    // An input wire joins p2, p3 and p4, so the part of p0 and p1 has fewer pads. Its middle is nearest to them.
    const context = contextOf(rowDsn([[10, -5], [20, -5], [13, -15], [15, -15], [17, -15]], { wiring: '(wire (path F 200 13000 -15000 17000 -15000)(net A))' }));
    const [first, second] = grow(context, 'A');
    expect([padsIn(context, second?.search.sources ?? []), padsIn(context, second?.search.targets ?? [])]).toEqual([['p0', 'p1'], ['p2', 'p3', 'p4']]);
    const start = second?.connection?.steps[0];
    expect(first?.connection?.steps).toContainEqual(start);
    expect(pointOf(context.lattice, start?.column ?? -1).x).toBeGreaterThan(120_000);
    expect(pointOf(context.lattice, start?.column ?? -1).x).toBeLessThan(180_000);
    expect(unroutedWith(context, 'A', [first, second].flatMap((made) => made?.connection ?? []))).toBe(0);
  });

  it('is searched for in a window that widens until there is a path', () => {
    const context = contextOf(readFixture('router/route/detour.dsn'));
    const made = grow(context, 'A');
    expect(made.map(({ connection }) => connection !== null)).toEqual([false, false, true]);
    const { ix0, iy0, nx, ny } = context.lattice;
    const windows = made.map(({ search }) => search.window);
    windows.slice(1).forEach((window, index) => {
      const before = windows[index];
      expect(window.ix0 < (before?.ix0 ?? NaN) && window.iy0 < (before?.iy0 ?? NaN)).toBe(true);
      expect(window.ix1 > (before?.ix1 ?? NaN) && window.iy1 > (before?.iy1 ?? NaN)).toBe(true);
    });
    expect(windows.at(-1)).toEqual({ ix0, iy0, ix1: ix0 + nx - 1, iy1: iy0 + ny - 1 });
  });

  it('leaves out a part that is out of reach, and connects the others', () => {
    // A frame around p1, which is the nearest to every other pad.
    const frame = '(keepout "" (polygon signal 0 12000 -7000 18000 -7000 18000 -13000 12000 -13000 12000 -7000) (window (polygon signal 0 12500 -7500 17500 -7500 17500 -12500 12500 -12500 12500 -7500)))';
    const context = contextOf(rowDsn([[5, -10], [15, -10], [25, -10], [26, -4]], { structure: frame }));
    const made = grow(context, 'A');
    expect(connectionsOf(made)).toHaveLength(2);
    expect(unroutedWith(context, 'A', connectionsOf(made))).toBe(1);
    // It is given up for good after one search of everything.
    const last = made.filter(({ search, connection }) => connection === null && padsIn(context, search.sources).includes('p1')).at(-1);
    expect(padsIn(context, last?.search.targets ?? [])).not.toContain('p1');
  });

  it('needs no search for a net in one part, or to a pad without access', () => {
    const joined = contextOf(rowDsn([[2, -10], [6, -10]], { wiring: '(wire (path F 200 2000 -10000 6000 -10000)(net A))' }));
    expect(grow(joined, 'A')).toEqual([]);
    const narrow = contextOf(readFixture('router/access/too-narrow.dsn'));
    expect(endpointsOf(narrow, padNamed(narrow.board, 'a1').id)).toEqual([]);
    expect(grow(narrow, 'A')).toEqual([]);
  });

  it('misses one connection between two pads, if one of them has no access or neither has', () => {
    const one = readFixture('router/access/too-narrow.dsn');
    const neither = one.replace('(pin Round a2 6500 -4500)', '(pin Finger a2 5051 -2000) (pin Finger x1 4751 -2000) (pin Finger x2 5351 -2000)');
    for (const [dsn, withoutAccess] of [[one, ['a1']], [neither, ['a1', 'a2']]] as const) {
      const context = contextOf(dsn);
      const { value, done } = growTree(context, fixedEndpoints(context), connectivityOf(context, 'A')).next();
      if (done !== true) throw new Error('there must be no search');
      expect(value.missing).toBe(unroutedWith(context, 'A', []));
      expect(value.cutOff.map((pad) => context.board.pads[pad]?.pin)).toEqual(withoutAccess);
    }
  });
});
