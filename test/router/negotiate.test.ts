import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifySes } from '../../src/api.js';
import { autoroute } from '../../src/autoroute.js';
import { type Board, EMPTY_WIRING, type NetId, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { resolveRules } from '../../src/model/rules.js';
import type { RouterContext } from '../../src/router/context.js';
import { columnOf, pitchFor } from '../../src/router/lattice.js';
import { conflictsOf, negotiatedCost, pressureOf, recordConflict } from '../../src/router/negotiate.js';
import { type RouteLimits, type RouteProgress, type RouteSession, createRouteSession } from '../../src/router/route.js';
import { type RoutedConnection, type RoutedNet, toWiring } from '../../src/router/routed.js';
import { type Endpoint, type SearchRequest, findPath, searchPath } from '../../src/router/search.js';
import { fixedEndpoints, growTree } from '../../src/router/tree.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { RANDOM_OPTIONS, STACKS, contextOf, generator, netNamed, randomDsn } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const LIMITS: RouteLimits = { seed: 1, maxPasses: 100, effortLimit: Infinity, timeLimitMs: null, maxLatticeNodes: Infinity };

const boardOf = (name: string): Board => loadBoard(readFixture(`router/${name}.dsn`)).board;

const sessionOf = (board: Board, limits: Partial<RouteLimits> = {}): RouteSession =>
  createRouteSession(board, resolveRules(board), netConnectivity(board, EMPTY_WIRING), { ...LIMITS, ...limits });

const everywhere = ({ lattice: { ix0, iy0, nx, ny } }: RouterContext): SearchRequest['window'] => ({ ix0, iy0, ix1: ix0 + nx - 1, iy1: iy0 + ny - 1 });

/** A connection along nodes of the first layer, given as node indices. */
const along = ({ lattice }: RouterContext, net: NetId, nodes: readonly (readonly [number, number])[]): RoutedConnection => ({
  net,
  steps: nodes.map(([ix, iy]) => ({ layerSlot: 0, column: columnOf(lattice, ix, iy) })),
  startEntry: null,
  endEntry: null,
  planeDrop: false,
});

const row = (iy: number, from: number, to: number): [number, number][] => Array.from({ length: to - from + 1 }, (_, index) => [from + index, iy]);
const column = (ix: number, from: number, to: number): [number, number][] => Array.from({ length: to - from + 1 }, (_, index) => [ix, from + index]);

/** Counts the connections as routed nets, one each. */
function routedWith({ occupancy }: RouterContext, connections: readonly RoutedConnection[]): Map<NetId, RoutedNet> {
  return new Map(
    connections.map((connection) => {
      const routed: RoutedNet = { net: connection.net, connections: [connection] };
      occupancy.stamp(routed);
      return [connection.net, routed];
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the price of a step', () => {
  it('is (base + history) * (1 + pressure * occupancy)', () => {
    const { step } = negotiatedCost(2);
    expect([step(10, 0, 0), step(10, 0, 7), step(10, 1, 0), step(14, 3, 6)]).toEqual([10, 17, 30, 140]);
    expect(negotiatedCost(0).step(14, 5, 3)).toBe(17);
  });

  it('is an integer that is not below the base, at any pressure', () => {
    for (const pressure of [0, 0.001, 0.3, 1.1, pressureOf(1), pressureOf(7), pressureOf(1000)]) {
      const { step, via } = negotiatedCost(pressure);
      for (const base of [1, 10, 14, via]) {
        for (const occupancy of [0, 1, 2, 9]) {
          for (const history of [0, 1, 130, 65535]) {
            const price = step(base, occupancy, history);
            expect(Number.isInteger(price) && price >= base + history).toBe(true);
            expect(step(base, occupancy + 1, history)).toBeGreaterThanOrEqual(price);
          }
        }
      }
    }
  });

  it('grows from pass to pass, up to a limit that keeps it finite', () => {
    const pressures = [1, 2, 3, 4, 5].map(pressureOf);
    expect(pressures).toEqual([...pressures].sort((a, b) => a - b));
    expect(new Set(pressures).size).toBe(pressures.length);
    expect(pressureOf(1000)).toBe(pressureOf(1_000_000));
  });
});

describe('a conflict', () => {
  const setUp = (): { context: RouterContext; A: NetId; B: NetId } => {
    const context = contextOf(readFixture('router/search/crossing.dsn'));
    return { context, A: netNamed(context.board, 'A'), B: netNamed(context.board, 'B') };
  };

  it('is where connections cross, and counts their places there', () => {
    const { context, A, B } = setUp();
    const { k } = context.lattice;
    const [across, down, apart] = [along(context, A, row(-50, 20, 60)), along(context, B, column(40, -70, -30)), along(context, B, row(-50 + k, 20, 60))];
    routedWith(context, [across]);
    expect(conflictsOf(context, across)).toBe(0);
    const [crossing] = routedWith(context, [down]).values();
    // The nodes less than k from the other wire.
    expect([conflictsOf(context, across), conflictsOf(context, down)]).toEqual([2 * k - 1, 2 * k - 1]);
    if (crossing !== undefined) context.occupancy.unstamp(crossing);
    routedWith(context, [apart]);
    expect([conflictsOf(context, across), conflictsOf(context, apart)]).toEqual([0, 0]);
  });

  it('can be at a via and at an entry segment', () => {
    const { context, A, B } = setUp();
    const { lattice } = context;
    const through: RoutedConnection = { ...along(context, A, []), steps: [0, 1].map((layerSlot) => ({ layerSlot, column: columnOf(lattice, 40, -50) })) };
    routedWith(context, [through, along(context, B, row(-48, 20, 60))]);
    // Only the via: no wire passes its node on either layer.
    expect(conflictsOf(context, through)).toBe(1);

    const necked = contextOf(readFixture('router/search/necked.dsn'));
    const entry = necked.access.entries.find(({ net, layer }) => net === netNamed(necked.board, 'A') && layer === 0);
    if (entry === undefined) throw new Error('net A must have an entry segment');
    const node = { layerSlot: 0, column: entry.column };
    const meeting: RoutedConnection = { net: entry.net, steps: [node], startEntry: entry.id, endEntry: null, planeDrop: false };
    const other: RoutedConnection = { net: netNamed(necked.board, 'B'), steps: [node, { layerSlot: 1, column: entry.column }], startEntry: null, endEntry: null, planeDrop: false };
    routedWith(necked, [meeting]);
    expect(conflictsOf(necked, meeting)).toBe(0);
    routedWith(necked, [other]);
    // Only the segment: no wire passes the node where it meets the target.
    expect(conflictsOf(necked, meeting)).toBe(1);
    const { history } = necked.occupancy;
    recordConflict(necked, meeting, true);
    expect([history.entry(entry.id) > 0, history.wire(0, 0, entry.column)]).toEqual([true, 0]);
  });

  it('makes its place and the nodes of its track around it more expensive, and leaves the rest alone', () => {
    const { context, A, B } = setUp();
    const { lattice, occupancy, profiles } = context;
    const { history } = occupancy;
    const [across, down] = [along(context, A, row(-50, 20, 60)), along(context, B, column(40, -70, -30))];
    routedWith(context, [across, down]);
    const at = (ix: number, iy: number, slot = 0): number => history.wire(profiles.wireOf(A), slot, columnOf(lattice, ix, iy));
    expect(at(40, -50)).toBe(0);
    recordConflict(context, across, false);
    const once = at(40, -50);
    expect(once).toBeGreaterThan(0);
    // Half a track of the finest class on either side, and not the tracks beside it, where the wire could go instead.
    const half = lattice.k / 2;
    expect([at(40, -50 + half), at(40, -50 - half)]).toEqual([once, once]);
    expect([at(40, -50 + half + 1), at(40, -50 - half - 1)]).toEqual([0, 0]);
    expect([at(20, -50), at(40, -60), at(40, -50, 1), history.via(profiles.viaOf(A), columnOf(lattice, 40, -50))]).toEqual([0, 0, 0, 0]);
    recordConflict(context, across, false);
    expect(at(40, -50)).toBe(2 * once);
  });

  it('covers the tracks beside the wire up to their centre lines as well, if asked to', () => {
    const { context, A, B } = setUp();
    const { lattice, occupancy, profiles } = context;
    const { history } = occupancy;
    const [across, down] = [along(context, A, row(-50, 20, 60)), along(context, B, column(40, -70, -30))];
    routedWith(context, [across, down]);
    const at = (ix: number, iy: number, slot = 0): number => history.wire(profiles.wireOf(A), slot, columnOf(lattice, ix, iy));
    recordConflict(context, across, true);
    const once = at(40, -50);
    expect(once).toBeGreaterThan(0);
    const { k } = lattice;
    expect([at(40, -50 + k), at(40, -50 - k)]).toEqual([once, once]);
    expect([at(40, -50 + k + 1), at(40, -50 - k - 1)]).toEqual([0, 0]);
    expect([at(20, -50), at(40, -50, 1)]).toEqual([0, 0]);
  });

  it('makes a search avoid the place once it is expensive enough', () => {
    const { context, A } = setUp();
    const { lattice, occupancy, profiles } = context;
    const node = (ix: number, iy: number): Endpoint => ({ kind: 'node', layerSlot: 0, column: columnOf(lattice, ix, iy) });
    const request: SearchRequest = { net: A, sources: [node(20, -50)], targets: [node(60, -50)], window: everywhere(context), maxExpansions: Infinity };
    const passes = (): boolean => findPath(context, request, negotiatedCost(1)).connection?.steps.some((step) => step.column === columnOf(lattice, 40, -50)) ?? false;
    expect(passes()).toBe(true);
    occupancy.history.addWire(profiles.wireOf(A), 0, columnOf(lattice, 40, -50), 100);
    expect(passes()).toBe(false);
  });
});

describe('the history of a place', () => {
  const { occupancy } = contextOf(readFixture('router/search/necked.dsn'));
  const { history } = occupancy;

  it('adds up, and stays at the greatest value that it can have', () => {
    expect([history.wire(0, 0, 5), history.via(0, 5), history.entry(0)]).toEqual([0, 0, 0]);
    for (const amount of [3, 4]) {
      history.addWire(0, 0, 5, amount);
      history.addVia(0, 5, amount);
      history.addEntry(0, amount);
    }
    expect([history.wire(0, 0, 5), history.via(0, 5), history.entry(0)]).toEqual([7, 7, 7]);
    expect([history.wire(0, 0, 6), history.wire(0, 1, 5), history.via(0, 6), history.entry(1)]).toEqual([0, 0, 0, 0]);
    history.addWire(0, 0, 5, 65535);
    expect(history.wire(0, 0, 5)).toBe(65535);
    expect(occupancy.wire(0, 0, 5)).toBe(0);
  });

  it('throws for a place that does not exist', () => {
    for (const wrong of [() => history.addWire(9, 0, 0, 1), () => history.addWire(0, 9, 0, 1), () => history.addVia(0, -1, 1), () => history.addEntry(-1, 1), () => history.wire(0, 9, 0)]) {
      expect(wrong).toThrow(RangeError);
    }
  });
});

it('a conflict is the only way that copper of two nets can be too close, also on random boards', () => {
  const random = generator(28);
  const seen = { violations: 0, kept: 0 };
  for (let round = 0; round < 8; round++) {
    const context = contextOf(randomDsn(STACKS[round % STACKS.length] ?? ['signal'], random), RANDOM_OPTIONS);
    const { board, occupancy } = context;
    const endpoints = fixedEndpoints(context);
    let nets: RoutedNet[] = [];
    // Every net is routed as if it was alone.
    for (const connectivity of netConnectivity(board, EMPTY_WIRING).filter(({ unrouted }) => unrouted > 0)) {
      const connections: RoutedConnection[] = [];
      const growth = growTree(context, endpoints, connectivity);
      for (let next = growth.next(); !next.done; ) {
        const { connection } = findPath(context, { ...next.value, maxExpansions: Infinity }, negotiatedCost(0));
        if (connection !== null) connections.push(connection);
        next = growth.next(connection);
      }
      nets.push({ net: connectivity.net, connections });
    }
    const violations = (): number => verifyBoard(board, toWiring(context, nets), RANDOM_OPTIONS).routerIntroduced.filter(({ kind }) => kind === 'short' || kind === 'clearance').length;
    seen.violations += violations();
    for (const net of nets) occupancy.stamp(net);
    nets = nets.map(({ net, connections }) => ({ net, connections: connections.filter((connection) => conflictsOf(context, connection) === 0) }));
    expect(violations()).toBe(0);
    seen.kept += nets.reduce((sum, { connections }) => sum + connections.length, 0);
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(0);
}, 60_000);

describe('negotiation', () => {
  it.each(['negotiate/blocking', 'negotiate/channel', 'search/necked'])('reroutes the nets in conflict only, until there is none: %s', async (name) => {
    const board = boardOf(name);
    const once = sessionOf(board, { maxPasses: 1 });
    expect(await once.run({})).toMatchObject({ stoppedBy: 'passes', passes: 1 });
    const partial = verifyBoard(board, once.wiring());
    expect([partial.unrouted > 0, partial.routerIntroduced]).toEqual([true, []]);

    const reports: RouteProgress[] = [];
    const session = sessionOf(board);
    const { stoppedBy, passes } = await session.run({ onProgress: (progress) => reports.push(progress) });
    expect([stoppedBy, passes > 1]).toEqual(['converged', true]);
    const { unrouted, routerIntroduced } = verifyBoard(board, session.wiring());
    expect([unrouted, routerIntroduced]).toEqual([0, []]);
    // A pass begins with a report, and has one more for each net that it routes.
    const routedIn = (pass: number): number => reports.filter((report) => report.phase === 'route' && report.pass === pass).length - 1;
    expect(routedIn(1)).toBe(board.nets.length);
    expect(reports.find(({ pass }) => pass === 2)?.conflicts).toBeGreaterThanOrEqual(2);
    expect(routedIn(2)).toBeLessThanOrEqual(reports.find(({ pass }) => pass === 2)?.conflicts ?? 0);
    expect(reports.at(-1)).toMatchObject({ phase: 'finalize', conflicts: 0 });
  });

  it('spreads nets that cross each other over the tracks of a channel that just holds them, cleanly and in few passes', async () => {
    // The channel is 1200 µm wide: two tracks of wires of 200 µm with 200 µm of clearance on each layer, for four nets.
    // For none of these seeds does the first lattice hold them, so they spread on a finer one. A history that covers the
    // tracks beside each conflict there as well takes 130 passes over these seeds.
    const dsn = readFixture('router/negotiate/capacity-channel.dsn');
    let passes = 0;
    for (const seed of [1, 2, 3, 4, 5]) {
      const result = await autoroute(dsn, { seed });
      expect([result.status, verifySes(dsn, result.ses).routerIntroduced]).toEqual(['complete', []]);
      passes += result.stats.passes;
    }
    expect(passes).toBeLessThan(120);
  }, 120_000);

  it('takes a bus whose nets all cross each other through a channel that just holds them, cleanly and in few passes', async () => {
    // Eight nets whose pins are in reverse order on either side of a channel 2000 µm wide: four tracks on each layer, and
    // every net must cross every other. A history that covers only the track of each wire, on the first lattice as well,
    // takes 277 passes over these seeds and leaves one of them unfinished.
    const dsn = readFixture('router/negotiate/crossing-bus.dsn');
    let passes = 0;
    for (const seed of [1, 2, 3, 4, 5]) {
      const result = await autoroute(dsn, { seed });
      expect([result.status, verifySes(dsn, result.ses).routerIntroduced]).toEqual(['complete', []]);
      passes += result.stats.passes;
    }
    expect(passes).toBeLessThan(60);
  }, 120_000);

  it('moves to half the pitch when it stagnates, if the lattice may have so many nodes', async () => {
    const board = boardOf('negotiate/narrow-channel');
    const fine = sessionOf(board);
    expect(fine.pitch).toBe(pitchFor(4000, 4));
    expect(await fine.run({})).toMatchObject({ stoppedBy: 'converged' });
    expect([fine.pitch, verifyBoard(board, fine.wiring()).unrouted]).toEqual([pitchFor(4000, 8), 0]);

    const coarse = sessionOf(board, { maxLatticeNodes: 20_000 });
    expect(await coarse.run({})).toMatchObject({ stoppedBy: 'converged' });
    const { unrouted, routerIntroduced } = verifyBoard(board, coarse.wiring());
    expect([coarse.pitch, unrouted, routerIntroduced]).toEqual([pitchFor(4000, 4), 1, []]);
  });

  it('moves there at once for a pad without access', async () => {
    const board = boardOf('access/tight-channel');
    expect(contextOf(readFixture('router/access/tight-channel.dsn')).access.terminals.some(({ kind }) => kind === 'none')).toBe(true);
    const session = sessionOf(board);
    expect(await session.run({})).toMatchObject({ stoppedBy: 'converged', passes: 1 });
    expect([session.pitch, verifyBoard(board, session.wiring()).unrouted]).toEqual([pitchFor(4000, 8), 0]);
  });

  it('goes back to the coarser lattice if the finer one gives fewer connections', async () => {
    const board = boardOf('negotiate/narrow-channel');
    let atCoarse = 0;
    let pitch = 0;
    const probe = sessionOf(board);
    await probe.run({
      onProgress: ({ expansions }) => {
        if (pitch === probe.pitch || pitch === 0) atCoarse = expansions;
        pitch ||= probe.pitch;
      },
    });
    expect(probe.pitch).toBeLessThan(pitch);
    // Only enough for a few nodes on the finer lattice.
    const session = sessionOf(board, { effortLimit: atCoarse + 10 });
    expect(await session.run({})).toMatchObject({ stoppedBy: 'effort', expansions: atCoarse + 10 });
    const { unrouted, routerIntroduced } = verifyBoard(board, session.wiring());
    expect([session.pitch, unrouted, routerIntroduced]).toEqual([pitch, 1, []]);
  });
});

describe('a long search', () => {
  it('pauses on the way, and finds the same as without pauses', () => {
    const context = contextOf(readFixture('router/route/tree.dsn'));
    const A = netNamed(context.board, 'SDA');
    const [corner, middle] = [0, columnOf(context.lattice, 100, -80)].map((at): Endpoint => ({ kind: 'node', layerSlot: 0, column: at }));
    if (corner === undefined || middle === undefined) throw new Error('there must be two endpoints');
    // No wire may be in the corner, so the search goes over all of the board.
    const request: SearchRequest = { net: A, sources: [middle], targets: [corner], window: everywhere(context), maxExpansions: Infinity };
    const search = searchPath(context, request, negotiatedCost(1));
    let pauses = 0;
    let next = search.next();
    for (; !next.done; next = search.next()) pauses += 1;
    expect(next.value).toEqual(findPath(context, request, negotiatedCost(1)));
    expect(next.value.expansions).toBeGreaterThan(40_000);
    expect(pauses).toBe(Math.floor(next.value.expansions / 2 ** 14));
  });
});

describe('dropping items of the cleaned wiring', () => {
  it('rips both connections of a wire that cleanup has merged from two', async () => {
    const board = boardOf('negotiate/in-line');
    const session = sessionOf(board);
    await session.run({});
    const wiring = session.wiring();
    expect([wiring.wires.length, verifyBoard(board, wiring).unrouted]).toEqual([1, 0]);
    expect(session.drop([{ kind: 'wire', index: 0 }])).toBe(2);
    const after = session.wiring();
    expect(after).toEqual(EMPTY_WIRING);
    const { unrouted, routerIntroduced } = verifyBoard(board, after);
    expect([unrouted, routerIntroduced]).toEqual([2, []]);
  });

  it.each(['route/tree', 'route/keys', 'negotiate/blocking', 'search/necked'])('rips at least one connection at a time until nothing is left: %s', async (name) => {
    const board = boardOf(name);
    const session = sessionOf(board);
    await session.run({});
    const sizeOf = ({ wires, vias }: Wiring): number => wires.length + vias.length;
    let wiring = session.wiring();
    expect(sizeOf(wiring)).toBeGreaterThan(0);
    while (sizeOf(wiring) > 0) {
      expect(session.drop([wiring.wires.length > 0 ? { kind: 'wire', index: 0 } : { kind: 'via', index: 0 }])).toBeGreaterThanOrEqual(1);
      const next = session.wiring();
      expect(sizeOf(next)).toBeLessThan(sizeOf(wiring));
      expect(verifyBoard(board, next).routerIntroduced).toEqual([]);
      wiring = next;
    }
    expect(verifyBoard(board, wiring).unrouted).toBe(verifyBoard(board, EMPTY_WIRING).unrouted);
  });

  it('needs no maps of the board for a session without connections', () => {
    const session = sessionOf(boardOf('route/tree'));
    const arrays = vi.spyOn(globalThis, 'Uint16Array');
    expect([session.wiring(), session.drop([])]).toEqual([EMPTY_WIRING, 0]);
    expect(arrays).not.toHaveBeenCalled();
  });
});
