import { describe, expect, it } from 'vitest';
import { type Board, EMPTY_WIRING, type NetComponent, type NetConnectivity, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { readFixture } from '../helpers/fixtures.js';
import { buildClean, dsn } from '../model/build/dsn.js';

/** Loads a board on which no normalisation changes the nets. */
function load(name: string): Board {
  const { board, diagnostics } = loadBoard(readFixture(`verify/connectivity/${name}.dsn`));
  expect(diagnostics).toEqual([]);
  return board;
}

/** A component as text: its pads by pin name, the rest by index. */
function describeComponent(board: Board, component: NetComponent): string {
  const list = (what: string, indices: readonly number[]): string[] => indices.map((index) => `${what}${index}`);
  return [
    ...component.pads.map((id) => board.pads[id]?.pin),
    ...list('plane', component.planes),
    ...list('wire', component.inputWires),
    ...list('via', component.inputVias),
    ...list('routedWire', component.routedWires),
    ...list('routedVia', component.routedVias),
  ].join(' ');
}

/** The components and the unrouted count of each net, by net name. */
function summary(board: Board, routed: Wiring = EMPTY_WIRING): Record<string, [string[], number]> {
  return Object.fromEntries(
    netConnectivity(board, routed).map(({ net, components, unrouted }) => [
      board.nets[net]?.name,
      [components.map((component) => describeComponent(board, component)), unrouted],
    ]),
  );
}

describe('netConnectivity', () => {
  it('connects pads that overlap or touch on a layer', () => {
    expect(summary(load('pads'))).toEqual({
      Overlap: [['overlapA overlapB'], 0],
      Touch: [['touchA touchB'], 0],
      Apart: [['apartA', 'apartB'], 1],
      Stacked: [['stackedFront', 'stackedBack'], 1],
      Joined: [['joinedFront joinedBack joinedThrough'], 0],
      Single: [['single'], 0],
      Empty: [[], 0],
    });
  });

  it('connects wires and vias by their copper, not by their vertices', () => {
    expect(summary(load('wires'))).toEqual({
      // The wire has no vertex at the pad in the middle.
      Passed: [['passedA passedMiddle passedB wire0'], 0],
      // One pad overlaps the side of the wire by 10 µm, the other is 0.1 µm away from it.
      Edge: [['grazed wire1', 'missed'], 1],
      Tee: [['teeA teeB teeC wire2 wire3'], 0],
      Change: [['changeFront changeBack wire4 wire5 via0'], 0],
      Open: [['openFront wire6', 'openBack wire7'], 1],
      // The wire between them has no net. A component without a pad is not an unrouted connection.
      Stub: [['stub', 'wire8'], 0],
      ViaEdge: [['viaTouched via1', 'viaMissed'], 1],
    });
  });

  it('connects copper to the planes of its net on their layer, but not inside a window', () => {
    const board = load('planes');
    expect(board.layers.map(({ routable }) => routable)).toEqual([true, false, true]);
    expect(summary(board)).toEqual({
      GND: [['inside viaWire onWindowEdge touching plane0 wire0 via0', 'above', 'inWindow', 'beside'], 3],
      VCC: [['front onSecond plane1 plane2', 'back', 'plane3'], 1],
      Signal: [['signalA', 'signalB'], 1],
    });
  });

  it('does not connect touching copper of different nets', () => {
    expect(summary(load('nets'))).toEqual({
      // The input via is apart from the pads of its net, and must be joined to them as well.
      A: [['leftA wire0', 'rightA wire2', 'via0'], 2],
      B: [['leftB rightB wire1 wire4'], 0],
      C: [['top wire3', 'bottom wire5'], 1],
    });
  });

  it('counts routed copper, and lists it apart from the input', () => {
    const board = load('wires');
    const open = board.nets.findIndex(({ name }) => name === 'Open');
    const routed: Wiring = {
      wires: [{ net: open, layer: 1, width: 2000, points: [{ x: 0, y: 0 }, { x: 10000, y: 0 }], origin: 'router' }],
      vias: [{ net: open, at: { x: 50000, y: -250000 }, via: 0, origin: 'router' }],
    };
    expect(summary(board, routed)).toEqual({
      ...summary(board),
      Open: [['openFront openBack wire6 wire7 routedVia0', 'routedWire0'], 0],
    });
  });

  it('rejects wiring that the board cannot hold', () => {
    const board = load('wires');
    const via = { net: 0, at: { x: 0, y: 0 }, via: 0, origin: 'router' } as const;
    expect(() => netConnectivity(board, { wires: [], vias: [{ ...via, net: 99 }] })).toThrow(RangeError);
    expect(() => netConnectivity(board, { wires: [], vias: [{ ...via, via: 99 }] })).toThrow(RangeError);
  });

  it('finds in random wirings the groups that follow from the pairs of items', () => {
    const board = buildClean(dsn({ network: '(net A)' }));
    let state = 20261217;
    const random = (bound: number): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * bound);
    };
    const groupsOf = (wiring: Wiring): number[][] => {
      const [net] = netConnectivity(board, wiring);
      return (net?.components ?? []).map(({ routedWires, routedVias }) => [...routedWires, ...routedVias.map((via) => wiring.wires.length + via)]);
    };
    const sizes = new Set<number>();
    for (let run = 0; run < 60; run++) {
      // A coarse grid, so that much of the copper touches exactly.
      const point = () => ({ x: 1000 * random(60), y: 1000 * random(60) });
      const wires = Array.from({ length: 20 }, () => {
        const start = point();
        const bend = { x: start.x + 1000 * (random(21) - 10), y: start.y + 1000 * (random(21) - 10) };
        const end = { x: bend.x, y: bend.y + 1000 * random(10) };
        return { net: 0, layer: random(2), width: 1000 * random(4), points: [start, bend, end], origin: 'router' as const };
      });
      const vias = Array.from({ length: 8 }, () => ({ net: 0, at: point(), via: 0, origin: 'router' as const }));
      const single: Wiring[] = [...wires.map((wire) => ({ wires: [wire], vias: [] })), ...vias.map((via) => ({ wires: [], vias: [via] }))];
      const meets = (a: Wiring, b: Wiring): boolean =>
        groupsOf({ wires: [...a.wires, ...b.wires], vias: [...a.vias, ...b.vias] }).length === 1;

      // Every item gets the lowest index in its group.
      const groupOf = single.map((_, index) => index);
      single.forEach((a, i) => {
        single.slice(0, i).forEach((b, j) => {
          const [from, to] = [groupOf[i], groupOf[j]].sort((x = 0, y = 0) => y - x);
          if (from !== to && meets(a, b)) groupOf.forEach((group, item) => { if (group === from) groupOf[item] = to ?? 0; });
        });
      });
      const expected = single
        .map((_, group) => groupOf.flatMap((own, item) => (own === group ? [item] : [])))
        .filter((items) => items.length > 0);
      expect(groupsOf({ wires, vias })).toEqual(expected);
      sizes.add(expected.length);
    }
    expect(sizes.size).toBeGreaterThan(5);
  });
});

describe('verifyBoard', () => {
  it('reports the connectivity of every net, the sum of unrouted connections and no violations', () => {
    const board = load('planes');
    const nets: readonly NetConnectivity[] = netConnectivity(board, EMPTY_WIRING);
    expect(nets.map(({ net }) => net)).toEqual([0, 1, 2]);
    expect(verifyBoard(board, EMPTY_WIRING)).toEqual({ unrouted: 5, nets, routerIntroduced: [], preExisting: [], constraints: [] });
  });
});
