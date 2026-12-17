import { describe, expect, it } from 'vitest';
import { MAX_COORD } from '../../src/geom/units.js';
import type { Board, ItemOrigin, NetId, Wiring } from '../../src/model/board.js';
import { type SesContent, parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import { boardWithNets, wiredBoard } from './wirings.js';

/** Returns a function that gives integers from 0 to below `bound`. */
function generator(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
}

/** Up to 30 wires and 30 vias. Their nets, which include "no net", are in random order. */
function randomWiring({ nets, layers, vias }: Board, origin: ItemOrigin, random: (bound: number) => number): Wiring {
  const net = (): NetId | null => {
    const id = random(nets.length + 1);
    return id === nets.length ? null : id;
  };
  const coordinate = (): number => random(2 * MAX_COORD - 1) - (MAX_COORD - 1);
  const point = () => ({ x: coordinate(), y: coordinate() });
  return {
    wires: Array.from({ length: random(31) }, () => ({
      net: net(),
      layer: random(layers.length),
      width: random(10_000),
      points: Array.from({ length: 2 + random(6) }, point),
      origin,
    })),
    vias: Array.from({ length: random(31) }, () => ({ net: net(), at: point(), via: random(vias.length), origin })),
  };
}

/** Sorts stably by net in board order, with copper without a net last. */
function byNet({ wires, vias }: Wiring): Wiring {
  const order = (a: { readonly net: NetId | null }, b: { readonly net: NetId | null }): number =>
    (a.net ?? MAX_COORD) - (b.net ?? MAX_COORD);
  return { wires: [...wires].sort(order), vias: [...vias].sort(order) };
}

function expectRoundTrip(board: Board, routed: Wiring): void {
  const { content, diagnostics } = parseSes(writeSes(board, routed), board);
  expect(diagnostics).toEqual([]);
  const sorted = content && { echoed: byNet(content.echoed), routed: byNet(content.routed) };
  expect(sorted).toEqual({ echoed: byNet(board.wiring), routed: byNet(routed) } satisfies SesContent);
}

describe('write, then parse', () => {
  it('gives back random unsorted wirings', () => {
    const random = generator(20261217);
    const board = wiredBoard();
    let unsorted = 0;
    for (let run = 0; run < 300; run += 1) {
      const wiring = run % 3 === 0 ? board.wiring : randomWiring(board, 'input', random);
      const routed = randomWiring(board, 'router', random);
      if (byNet(routed).wires.some((wire, index) => wire !== routed.wires[index])) unsorted += 1;
      expectRoundTrip({ ...board, wiring }, routed);
    }
    expect(unsorted).toBeGreaterThan(200);
  });

  it('keeps special names apart, and a net with the empty name apart from no net', () => {
    const names = ['', ' ', 'a b', '(', ')', 'Net-(R1-Pad2)', "KiCad's", 'C:\\x', '#1', '/SDA', 'Неверх', '__proto__', 'net', '(PN', '1e3', 'a\tb'];
    const board = boardWithNets(names);
    expect(board.nets.map(({ name }) => name)).toEqual(names);
    const copper = (origin: ItemOrigin): Wiring => ({
      wires: [null, ...board.nets.map(({ id }) => id)].map((net, index) => ({
        net, layer: 0, width: index, points: [{ x: 0, y: 0 }, { x: index, y: 0 }], origin,
      })),
      vias: [],
    });
    expectRoundTrip({ ...board, wiring: copper('input') }, copper('router'));
  });

  it('keeps special names of layers and padstacks', () => {
    const board = boardWithNets(['A']);
    const renamed: Board = {
      ...board,
      layers: board.layers.map((layer) => ({ ...layer, name: `(layer ${layer.id})` })),
      vias: board.vias.map((via) => ({ ...via, name: 'Via[0-1] 600:300' })),
    };
    expectRoundTrip(renamed, randomWiring(renamed, 'router', generator(7)));
  });
});
