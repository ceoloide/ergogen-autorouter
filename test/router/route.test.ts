import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Board, EMPTY_WIRING, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { resolveRules } from '../../src/model/rules.js';
import { pitchFor } from '../../src/router/lattice.js';
import { type RouteLimits, type RouteProgress, type RouteSession, createRouteSession } from '../../src/router/route.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { RANDOM_OPTIONS, STACKS, generator, netNamed, randomDsn } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const NO_LIMITS: RouteLimits = { seed: 1, maxPasses: Infinity, effortLimit: Infinity, timeLimitMs: null, maxLatticeNodes: Infinity };

function sessionOf(board: Board, limits: Partial<RouteLimits> = {}, options = {}): RouteSession {
  return createRouteSession(board, resolveRules(board, options), netConnectivity(board, EMPTY_WIRING), { ...NO_LIMITS, ...limits });
}

const boardOf = (name: string): Board => loadBoard(readFixture(`router/route/${name}.dsn`)).board;

async function routed(board: Board): Promise<RouteSession> {
  const session = sessionOf(board);
  await session.run({});
  return session;
}

const unroutedOf = (board: Board, wiring: Wiring): number[] => verifyBoard(board, wiring).nets.map(({ unrouted }) => unrouted);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a run', () => {
  it('connects every net, without a violation', async () => {
    const board = boardOf('tree');
    const session = sessionOf(board);
    expect(session.wiring()).toEqual(EMPTY_WIRING);
    expect(session.pitch).toBe(pitchFor(4000, 4));
    const { stoppedBy, passes, expansions } = await session.run({});
    expect([stoppedBy, passes, expansions > 0]).toEqual(['converged', 1, true]);
    const wiring = session.wiring();
    expect(wiring.wires.every(({ origin }) => origin === 'router')).toBe(true);
    const { unrouted, routerIntroduced } = verifyBoard(board, wiring);
    expect([unrouted, routerIntroduced]).toEqual([0, []]);
  });

  it('never breaks a rule on random boards', async () => {
    const random = generator(20);
    for (let round = 0; round < 12; round++) {
      const { board } = loadBoard(randomDsn(STACKS[round % STACKS.length] ?? ['signal'], random));
      const session = sessionOf(board, {}, RANDOM_OPTIONS);
      const before = verifyBoard(board, EMPTY_WIRING, RANDOM_OPTIONS).unrouted;
      await session.run({});
      const { unrouted, routerIntroduced } = verifyBoard(board, session.wiring(), RANDOM_OPTIONS);
      expect(routerIntroduced).toEqual([]);
      expect(unrouted).toBeLessThan(before);
    }
  }, 180_000);

  it('moves to a quarter of the pitch if a channel is too narrow for half of it', async () => {
    const board = boardOf('exact-fit');
    const session = await routed(board);
    const { wires } = session.wiring();
    expect([session.pitch, verifyBoard(board, session.wiring()).unrouted, wires.map(({ width }) => width)]).toEqual([pitchFor(5500, 16), 0, [3000]]);

    const limited = sessionOf(board, { maxLatticeNodes: 30_000 });
    expect(await limited.run({})).toMatchObject({ stoppedBy: 'converged' });
    expect(verifyBoard(board, limited.wiring()).unrouted).toBe(1);
  });

  it('leads out of a pad between others by a neck that is longer than usual', async () => {
    const board = boardOf('long-neck');
    const session = await routed(board);
    const { unrouted, routerIntroduced } = verifyBoard(board, session.wiring());
    expect([unrouted, routerIntroduced]).toEqual([0, []]);
    const necks = session.wiring().wires.filter(({ width }) => width < 10_000);
    expect(necks.map(({ points }) => points.length)).toEqual([2]);
    // It passes between two pads that are 812.8 um apart.
    expect(necks[0]?.width).toBeLessThanOrEqual(8128 - 2 * 2540);
  });

  it('makes the longer necks on a lattice where every pad has access', async () => {
    const board = boardOf('long-neck-finer');
    // At the usual pitch no node is in the channel to the other pad, so nothing is routed there.
    const session = await routed(board);
    const { unrouted, routerIntroduced } = verifyBoard(board, session.wiring());
    expect([session.pitch, unrouted, routerIntroduced]).toEqual([pitchFor(12_540, 8), 0, []]);
  });

  it('narrows the necks to pads side by side, so that two wide nets do not block each other', async () => {
    const board = boardOf('adjacent-necks');
    const session = await routed(board);
    const { unrouted, routerIntroduced } = verifyBoard(board, session.wiring());
    expect([unrouted, routerIntroduced]).toEqual([0, []]);
    expect(session.wiring().wires.some(({ width }) => width === 5100)).toBe(true);
  });

  it('connects what was dropped when it is run again', async () => {
    const board = boardOf('tree');
    const session = await routed(board);
    session.wiring();
    session.drop([{ kind: 'wire', index: 0 }]);
    expect(verifyBoard(board, session.wiring()).unrouted).toBeGreaterThan(0);
    await session.run({});
    const { unrouted, routerIntroduced } = verifyBoard(board, session.wiring());
    expect([unrouted, routerIntroduced]).toEqual([0, []]);
  });

  it('reports its progress', async () => {
    const board = boardOf('tree');
    const reports: RouteProgress[] = [];
    const { expansions } = await sessionOf(board).run({ onProgress: (progress) => reports.push(progress) });
    expect(reports.map(({ phase }) => phase)).toEqual(['prepare', ...Array.from({ length: 6 }, () => 'route'), 'finalize']);
    expect(reports.map(({ netsRouted }) => netsRouted)).toEqual([0, 0, 1, 2, 3, 4, 5, 5]);
    expect(reports.every(({ netsTotal, conflicts }) => netsTotal === 5 && conflicts === 0)).toBe(true);
    expect([reports[0]?.pass, reports[0]?.expansions]).toEqual([0, 0]);
    expect([reports.at(-1)?.pass, reports.at(-1)?.expansions]).toEqual([1, expansions]);
  });

  it('throws for a limit on the lattice that leaves no node per layer', () => {
    expect(() => sessionOf(boardOf('tree'), { maxLatticeNodes: 1 })).toThrow(RangeError);
  });
});

describe('the limits of a run', () => {
  const board = boardOf('tree');

  it('do not matter for a board that needs no routing', async () => {
    const { board: done } = loadBoard(readFixture('model/build/role-signal.dsn'));
    const session = sessionOf(done, { maxPasses: 0, effortLimit: 0, timeLimitMs: 0 });
    expect(await session.run({})).toEqual({ stoppedBy: 'converged', passes: 0, expansions: 0 });
  });

  it('stop it before the first pass', async () => {
    const session = sessionOf(board, { maxPasses: 0 });
    expect(await session.run({})).toEqual({ stoppedBy: 'passes', passes: 0, expansions: 0 });
    expect(session.wiring()).toEqual(EMPTY_WIRING);
  });

  it('stop it at the greatest number of expansions, always with the same legal result', async () => {
    const { expansions } = await sessionOf(board).run({});
    for (const effortLimit of [0, 100, Math.floor(expansions / 2), expansions - 1]) {
      const sessions = [sessionOf(board, { effortLimit }), sessionOf(board, { effortLimit })];
      for (const session of sessions) expect(await session.run({})).toEqual({ stoppedBy: 'effort', passes: 1, expansions: effortLimit });
      const [wiring, again] = sessions.map((session) => session.wiring());
      expect(again).toEqual(wiring);
      const { unrouted, routerIntroduced } = verifyBoard(board, wiring ?? EMPTY_WIRING);
      expect(routerIntroduced).toEqual([]);
      expect(unrouted).toBeGreaterThan(0);
    }
    expect(await sessionOf(board, { effortLimit: expansions }).run({})).toEqual({ stoppedBy: 'converged', passes: 1, expansions });
  });

  it('stop it when the time is over, with what it has', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1));
    const session = sessionOf(board, { timeLimitMs: 12 });
    expect(await session.run({})).toMatchObject({ stoppedBy: 'time', passes: 1 });
    const { unrouted, routerIntroduced } = verifyBoard(board, session.wiring());
    expect(routerIntroduced).toEqual([]);
    expect(unrouted).toBeGreaterThan(0);
    expect(unrouted).toBeLessThan(verifyBoard(board, EMPTY_WIRING).unrouted);
    expect(await sessionOf(board, { timeLimitMs: 0 }).run({})).toMatchObject({ stoppedBy: 'time', expansions: 0 });
  });
});

describe('dropping items', () => {
  const board = boardOf('tree');
  const SDA = netNamed(board, 'SDA');
  const total = verifyBoard(board, EMPTY_WIRING).nets.map(({ unrouted }) => unrouted);

  it('rips exactly the connection that laid a wire', async () => {
    const twoPads = boardOf('detour');
    const session = await routed(twoPads);
    const before = session.wiring();
    const B = netNamed(twoPads, 'B');
    const index = before.wires.findIndex(({ net }) => net === B);
    expect(session.drop([{ kind: 'wire', index }])).toBe(1);
    const after = session.wiring();
    expect(after.wires).toEqual(before.wires.filter(({ net }) => net !== B));
    expect(after.vias).toEqual(before.vias.filter(({ net }) => net !== B));
    expect(unroutedOf(twoPads, before)).toEqual([0, 0]);
    expect(unroutedOf(twoPads, after)).toEqual(twoPads.nets.map(({ id }) => (id === B ? 1 : 0)));
  });

  it('leaves the other connections of the net', async () => {
    const session = await routed(board);
    const before = session.wiring();
    const own = before.wires.flatMap(({ net }, index) => (net === SDA ? [index] : []));
    expect(unroutedOf(board, before)[SDA]).toBe(0);
    expect(session.drop([{ kind: 'wire', index: own[0] ?? -1 }])).toBe(1);
    const after = session.wiring();
    expect(unroutedOf(board, after)[SDA]).toBe(1);
    expect(after.wires.some(({ net }) => net === SDA)).toBe(true);
    for (const wire of after.wires) expect(before.wires).toContainEqual(wire);
    expect(after.wires.filter(({ net }) => net !== SDA)).toEqual(before.wires.filter(({ net }) => net !== SDA));
  });

  it('rips the connection of a via', async () => {
    const session = await routed(board);
    const before = session.wiring();
    expect(before.vias.length).toBeGreaterThan(0);
    const [via] = before.vias;
    expect(session.drop([{ kind: 'via', index: 0 }])).toBe(1);
    expect(session.wiring().vias).not.toContainEqual(via);
  });

  it('finds the owners of all items before it rips one', async () => {
    const session = await routed(board);
    const wiring = session.wiring();
    const first = { kind: 'wire', index: wiring.wires.findIndex(({ net }) => net === SDA) } as const;
    expect(session.drop([first, first])).toBe(1);
    // That wire is gone, so nothing owns it, and the rest of the net goes.
    expect(session.drop([first])).toBe((total[SDA] ?? 0) - 1);
    expect(session.drop([first])).toBe(0);
    expect(unroutedOf(board, session.wiring())[SDA]).toBe(total[SDA]);
  });

  it('rips at least one connection at a time, until nothing is left', async () => {
    const session = await routed(board);
    for (let wiring = session.wiring(); wiring.wires.length + wiring.vias.length > 0; wiring = session.wiring()) {
      const count = session.drop([wiring.wires.length > 0 ? { kind: 'wire', index: 0 } : { kind: 'via', index: 0 }]);
      expect(count).toBeGreaterThan(0);
    }
    // Not every connection was dropped by name: `wiring` leaves out those that only led to another one.
    expect(unroutedOf(board, session.wiring())).toEqual(total);
    expect(session.drop([])).toBe(0);
  });

  it('throws for an item that the last wiring does not have', async () => {
    const session = await routed(board);
    const { wires } = session.wiring();
    for (const index of [-1, wires.length, 0.5]) expect(() => session.drop([{ kind: 'wire', index }])).toThrow(RangeError);
    expect(session.wiring().wires).toEqual(wires);
  });
});
