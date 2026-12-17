import { describe, expect, it } from 'vitest';
import { verifySes } from '../../src/api.js';
import { contains } from '../../src/geom/distance.js';
import { EMPTY_WIRING, type Wiring } from '../../src/model/board.js';
import type { AccessKind, EntrySegment, OnNetNode } from '../../src/router/access.js';
import type { RouterContext } from '../../src/router/context.js';
import { pointOf } from '../../src/router/lattice.js';
import { planeContains } from '../../src/router/planes.js';
import { toWiring } from '../../src/router/routed.js';
import { HARD_BLOCK, findPath } from '../../src/router/search.js';
import { wireLegal } from '../../src/router/static-maps.js';
import { writeSes } from '../../src/ses/write.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { contextOf, endpointsOf, netNamed, padNamed } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const fixture = (name: string): string => readFixture(`router/planes/${name}.dsn`);

const kindsOf = ({ board, access }: RouterContext): Record<string, AccessKind> =>
  Object.fromEntries(access.terminals.map(({ pad, kind }) => [board.pads[pad]?.pin ?? '', kind]));

const inPlanes = ({ access }: RouterContext): OnNetNode[] => [...access.onNet].filter(({ item }) => item.kind === 'plane');

const entriesOf = ({ board, access }: RouterContext, pin: string): EntrySegment[] => access.entries.filter(({ pad }) => pad === padNamed(board, pin).id);

const widestOf = (entries: readonly EntrySegment[]): number => Math.max(...entries.map(({ width }) => width));

describe('a pad that touches a plane of its net', () => {
  it.each<[string, Record<string, AccessKind>]>([
    // A pad on the front only is not in the plane below it. The plane is on a layer that is not routable.
    ['one-layer', { inside: 'in-plane', surface: 'full-width-center', inWindow: 'full-width-center', a1: 'full-width-center', a2: 'full-width-center' }],
    [
      'three-layers',
      { inside: 'in-plane', touching: 'in-plane', beside: 'full-width-center', surface: 'full-width-center', inWindow: 'full-width-center', a1: 'full-width-center', a2: 'full-width-center' },
    ],
    // v1 is in the planes of GND too, and g2 in the one of VCC.
    ['four-layers', { g1: 'in-plane', g2: 'full-width-center', g3: 'full-width-center', v1: 'in-plane', v2: 'full-width-center', a1: 'full-width-center', a2: 'full-width-center' }],
  ])('is in-plane, and no other pad is: %s', (name, kinds) => {
    const context = contextOf(fixture(name));
    expect(kindsOf(context)).toEqual(kinds);
    const { board, access } = context;
    for (const { pad: id, kind } of access.terminals) {
      // For the verifier it is one component with the plane, without any wiring.
      const components = netConnectivity(board, EMPTY_WIRING)[board.pads[id]?.net ?? -1]?.components ?? [];
      expect(components.some(({ pads, planes }) => pads.includes(id) && planes.length > 0)).toBe(kind === 'in-plane');
    }
  });

  it('is not in-plane if there is a unit between them', () => {
    expect(kindsOf(contextOf(fixture('three-layers').replace('touching 3500 ', 'touching 3499.9 ')))).toMatchObject({ touching: 'full-width-center' });
  });

  it('still has its own on-net nodes, for wires to other parts of the net', () => {
    const { board, access } = contextOf(fixture('three-layers'));
    const inside = padNamed(board, 'inside').id;
    const slots = [...access.onNet].filter(({ item }) => item.kind === 'pad' && item.index === inside).map(({ layerSlot }) => layerSlot);
    expect(new Set(slots)).toEqual(new Set([0, 1, 2]));
  });
});

describe('the on-net nodes in planes', () => {
  it.each(['one-layer', 'three-layers', 'four-layers', 'necked-to-plane'])('are the legal nodes inside them on routable layers: %s', (name) => {
    const context = contextOf(fixture(name));
    const { board, profiles, lattice, maps } = context;
    const expected = board.planes.flatMap(({ net, layer, shape }, index) => {
      const layerSlot = lattice.layers.indexOf(layer);
      return Array.from({ length: layerSlot < 0 ? 0 : lattice.nx * lattice.ny }, (_, column) => column)
        .filter((column) => wireLegal(maps, net, profiles.wireOf(net), layerSlot, column) && contains(shape, pointOf(lattice, column)))
        .map((column): OnNetNode => ({ net, layerSlot, column, item: { kind: 'plane', index } }));
    });
    expect(inPlanes(context)).toEqual(expected);
    expect(expected.length > 100).toBe(name !== 'one-layer');
  });

  it('have those on the edges', () => {
    // A lattice of 1017 units, and a plane whose corners are nodes.
    const corners = [[40, 20], [60, 20], [60, 40], [40, 40], [40, 20]].map(([x = 0, y = 0]) => `${x * 101.7} ${-y * 101.7}`).join('  ');
    const context = contextOf(fixture('three-layers').replace(/\(plane GND[\s\S]*?\)\)\)\n/, `(plane GND (polygon Inner 0  ${corners}))\n`));
    expect([context.lattice.pitch, context.board.planes.length]).toEqual([1017, 1]);
    const columns = new Set(inPlanes(context).map(({ column }) => column));
    const { ix0, iy0, nx } = context.lattice;
    const has = (ix: number, iy: number): boolean => columns.has((iy - iy0) * nx + ix - ix0);
    expect([has(40, -30), has(60, -30), has(50, -20), has(50, -40), has(60, -40)]).toEqual([true, true, true, true, true]);
    expect([has(39, -30), has(61, -30), has(50, -19), has(50, -41)]).toEqual([false, false, false, false]);
  });

  it('come after all others, and again in each iteration', () => {
    const { access } = contextOf(fixture('four-layers'));
    const all = [...access.onNet];
    const first = all.findIndex(({ item }) => item.kind === 'plane');
    expect(all.slice(0, first).every(({ item }) => item.kind === 'pad')).toBe(true);
    expect(all.slice(first).every(({ item }) => item.kind === 'plane')).toBe(true);
    expect([...access.onNet]).toEqual(all);
  });
});

describe('a pad that only a neck into a plane of its net can connect', () => {
  const dsn = fixture('necked-to-plane');
  const context = contextOf(dsn);
  const net = netNamed(context.board, 'GND');
  const entries = entriesOf(context, 'g1');
  const intoPlane = entries.filter(({ end }) => planeContains(context.board, net, 0, end));

  it('is necked-to-plane', () => {
    expect(kindsOf(context)).toEqual({ b1: 'full-width-center', g1: 'necked-to-plane', b2: 'full-width-center', g2: 'in-plane' });
    expect(intoPlane.length).toBeGreaterThan(10);
  });

  it('gets entry segments that end in the plane, where no wire of the full width may be', () => {
    const { maps, profiles } = context;
    const inCopper = intoPlane.filter(({ endsIn }) => endsIn === 'own-copper');
    expect(inCopper.length).toBeGreaterThan(10);
    for (const { column } of inCopper) expect(wireLegal(maps, net, profiles.wireOf(net), 0, column)).toBe(false);
  });

  it('gets the width that leaves the clearance and the guard to the pads beside it, 500 µm from its centre', () => {
    expect(widestOf(intoPlane)).toBe(2 * (5000 - 2000 - 2));
    expect(kindsOf(contextOf(dsn, { minNeckWidth: 599.6 }))).toMatchObject({ g1: 'necked-to-plane' });
    expect(kindsOf(contextOf(dsn, { minNeckWidth: 599.7 }))).toMatchObject({ g1: 'none' });
  });

  it.each(['own-copper', 'node'] as const)('is connected by such a segment that ends in %s, from DSN to SES', (endsIn) => {
    const [entry] = intoPlane.filter((candidate) => candidate.endsIn === endsIn).sort((a, b) => b.width - a.width);
    if (entry === undefined) throw new Error('there is no such segment');
    const { layer, width, anchor, end } = entry;
    const routed: Wiring = { wires: [{ net, layer, width, points: [anchor, end], origin: 'router' }], vias: [] };
    const report = verifySes(dsn, writeSes(context.board, routed));
    expect([verifyBoard(context.board, EMPTY_WIRING).unrouted - report.unrouted, report.routerIntroduced]).toEqual([1, []]);
  });

  it('has no segment that only ends in a plane that it touches already', () => {
    const touching = contextOf(dsn.replaceAll('000 -3000', '000 -2500'));
    expect(kindsOf(touching)).toMatchObject({ g1: 'in-plane' });
    const own = entriesOf(touching, 'g1');
    expect(own.length).toBeGreaterThan(0);
    expect(own.filter(({ endsIn }) => endsIn !== 'node')).toEqual([]);
  });
});

describe('a wire to an on-net node in a plane', () => {
  it.each([
    ['three-layers', 'beside'],
    ['three-layers', 'surface'],
    ['four-layers', 'g2'],
    ['four-layers', 'g3'],
    ['four-layers', 'v2'],
  ])('connects the pad, from DSN to SES: %s, %s', (name, pin) => {
    const dsn = fixture(name);
    const context = contextOf(dsn);
    const { board, lattice } = context;
    const { id, net } = padNamed(board, pin);
    if (net === null) throw new Error(`${pin} has no net`);
    const { ix0, iy0, nx, ny } = lattice;
    const { connection } = findPath(
      context,
      {
        net,
        sources: endpointsOf(context, id),
        targets: inPlanes(context).filter((node) => node.net === net).map(({ layerSlot, column }) => ({ kind: 'node', layerSlot, column })),
        window: { ix0, iy0, ix1: ix0 + nx - 1, iy1: iy0 + ny - 1 },
        maxExpansions: Infinity,
      },
      HARD_BLOCK,
    );
    if (connection === null) throw new Error('there is no path');
    const report = verifySes(dsn, writeSes(board, toWiring(context, [{ net, connections: [connection] }])));
    expect([verifyBoard(board, EMPTY_WIRING).unrouted - report.unrouted, report.routerIntroduced]).toEqual([1, []]);
  });
});
