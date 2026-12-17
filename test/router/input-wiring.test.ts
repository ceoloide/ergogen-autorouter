import { describe, expect, it } from 'vitest';
import { contains } from '../../src/geom/distance.js';
import { type Shape, capsule, circle } from '../../src/geom/shapes.js';
import { type Board, EMPTY_WIRING, type NetId } from '../../src/model/board.js';
import type { OnNetNode } from '../../src/router/access.js';
import type { RouterContext } from '../../src/router/context.js';
import { pointOf } from '../../src/router/lattice.js';
import { HARD_BLOCK, findPath } from '../../src/router/search.js';
import { viaLegal, wireLegal } from '../../src/router/static-maps.js';
import { type TreeSearch, fixedEndpoints, growTree } from '../../src/router/tree.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { RANDOM_OPTIONS, STACKS, contextOf, generator, netNamed, padNamed, randomDsn } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const fixture = (name: string): string => readFixture(`router/wiring/${name}.dsn`);

/** The copper of every input wire and via, with its net and its layer, or null for every layer. */
function wiringCopper({ wiring, vias }: Board): { item: OnNetNode['item']; net: NetId | null; layer: number | null; shapes: Shape[] }[] {
  return [
    ...wiring.wires.map(({ net, layer, width, points }, index) => ({
      item: { kind: 'input-wire', index } as const,
      net,
      layer,
      shapes: points.slice(1).map((to, segment) => capsule(points[segment] ?? to, to, width / 2)),
    })),
    ...wiring.vias.map(({ net, at, via }, index) => ({ item: { kind: 'input-via', index } as const, net, layer: null, shapes: [circle(at, (vias[via]?.diameter ?? 0) / 2)] })),
  ];
}

/** The searches that connect a net, each answered with its result. */
function searchesOf(context: RouterContext, name: string): TreeSearch[] {
  const net = netConnectivity(context.board, EMPTY_WIRING)[netNamed(context.board, name)];
  if (net === undefined) throw new Error(`there is no net ${name}`);
  const growth = growTree(context, fixedEndpoints(context), net);
  const searches: TreeSearch[] = [];
  for (let next = growth.next(); !next.done; ) {
    searches.push(next.value);
    next = growth.next(findPath(context, { ...next.value, maxExpansions: Infinity }, HARD_BLOCK).connection);
  }
  return searches;
}

describe('the on-net nodes in input wiring', () => {
  it('are the legal nodes inside its copper, on random boards', () => {
    const random = generator(20261217);
    const seen = { 'input-wire': 0, 'input-via': 0 };
    for (let round = 0; round < 24; round++) {
      const { board, profiles, lattice, maps, access } = contextOf(randomDsn(STACKS[round % STACKS.length] ?? [], random), RANDOM_OPTIONS);
      const expected = wiringCopper(board).flatMap(({ item, net, layer, shapes }) =>
        lattice.layers.flatMap((slotLayer, layerSlot) => {
          if (net === null || profiles.wireOf(net) < 0 || (layer !== null && layer !== slotLayer)) return [];
          return Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column)
            .filter((column) => wireLegal(maps, net, profiles.wireOf(net), layerSlot, column) && shapes.some((shape) => contains(shape, pointOf(lattice, column))))
            .map((column): OnNetNode => ({ net, layerSlot, column, item }));
        }),
      );
      expect([...access.onNet].filter(({ item }) => item.kind !== 'pad')).toEqual(expected);
      for (const { item } of expected) if (item.kind === 'input-wire' || item.kind === 'input-via') seen[item.kind] += 1;
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(100);
  });

  it('are on every routable layer of an input via', () => {
    const { access } = contextOf(fixture('via'));
    const slots = [...access.onNet].filter(({ item }) => item.kind === 'input-via').map(({ layerSlot }) => layerSlot);
    expect(new Set(slots)).toEqual(new Set([0, 1]));
  });
});

describe('an entry segment', () => {
  it('can end in an input wire of the net, where no full-width wire may be', () => {
    const { board, access } = contextOf(fixture('own-copper'));
    const pad = padNamed(board, 'a1').id;
    const entries = access.entries.filter((entry) => entry.pad === pad);
    const [wire] = wiringCopper(board);
    expect([...access.onNet].some(({ item }) => item.kind === 'input-wire' && item.index === 0)).toBe(true);
    expect(entries.length).toBeGreaterThan(0);
    for (const { endsIn, end } of entries) {
      expect(endsIn).toBe('own-copper');
      expect(wire?.shapes.some((shape) => contains(shape, end))).toBe(true);
    }
  });
});

describe('a part of a net', () => {
  it('has the endpoints of its input wiring, so that a search leads there and not only to its pads', () => {
    const context = contextOf(fixture('pad-centre'));
    const searches = searchesOf(context, 'A');
    expect(searches).toHaveLength(1);
    const [{ net, sources, targets } = { net: -1, sources: [], targets: [] }] = searches;
    const inWire = fixedEndpoints(context)['input-wire'][0] ?? [];
    expect([net, inWire.length > 100]).toEqual([netNamed(context.board, 'A'), true]);
    expect(targets).toEqual(expect.arrayContaining([inWire[0], inWire.at(-1)]));
    expect(sources).not.toContainEqual(inWire[0]);
  });

  it('is not input wiring without a pad', () => {
    const dsn = fixture('pad-centre').replace('(wiring', '(wiring (wire (path F.Cu 200  10000 -7000  12000 -7000)(net A))');
    const context = contextOf(dsn);
    expect(context.board.wiring.wires).toHaveLength(2);
    expect(fixedEndpoints(context)['input-wire'][0]?.length).toBeGreaterThan(0);
    const [search, ...rest] = searchesOf(context, 'A');
    expect(rest).toEqual([]);
    expect(search?.targets).not.toContainEqual(fixedEndpoints(context)['input-wire'][0]?.[0]);
  });
});

it('keeps the wires and vias of other nets away, whatever the type of the input wire is', () => {
  const blockedWith = (type: string): [number, number] => {
    const { board, profiles, lattice, maps } = contextOf(fixture('wide').replace('(net A))', `(net A)${type})`));
    const net = netNamed(board, 'B');
    const columns = Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column).filter((column) => {
      const { x, y } = pointOf(lattice, column);
      return Math.abs(x - 100_000) < 1250 + 2000 + 1000 && y < -40_000 && y > -80_000;
    });
    expect(columns.some((column) => wireLegal(maps, net, profiles.wireOf(net), 0, column) || viaLegal(maps, net, profiles.viaOf(net), column))).toBe(false);
    expect(columns.every((column) => wireLegal(maps, net, profiles.wireOf(net), 1, column))).toBe(true);
    const own = netNamed(board, 'A');
    expect(columns.every((column) => wireLegal(maps, own, profiles.wireOf(own), 0, column))).toBe(true);
    return [columns.length, board.wiring.wires.length];
  };
  for (const type of ['(type route)', '(type protect)', '(type fix)']) expect(blockedWith(type)).toEqual(blockedWith(''));
});
