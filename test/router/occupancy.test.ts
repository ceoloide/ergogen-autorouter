import { describe, expect, it, vi } from 'vitest';
import { gap, pointSkeletonDistance } from '../../src/geom/distance.js';
import { type Shape, capsule, circle } from '../../src/geom/shapes.js';
import { EPS, GUARD } from '../../src/geom/units.js';
import type { NetId } from '../../src/model/board.js';
import type { EntrySegment } from '../../src/router/access.js';
import type { RouterContext } from '../../src/router/context.js';
import { columnOf, pointOf, rho } from '../../src/router/lattice.js';
import { createOccupancy } from '../../src/router/occupancy.js';
import { type PathStep, type RoutedConnection, type RoutedNet, toWiring } from '../../src/router/routed.js';
import { buildStaticMaps } from '../../src/router/static-maps.js';
import { RANDOM_OPTIONS, STACKS, contextOf, generator, netNamed, randomDsn } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const connection = (net: NetId, steps: readonly PathStep[], startEntry: number | null = null, endEntry: number | null = null): RoutedConnection => ({
  net,
  steps,
  startEntry,
  endEntry,
  planeDrop: false,
});
const routed = (net: NetId, ...paths: (readonly PathStep[])[]): RoutedNet => ({ net, connections: paths.map((steps) => connection(net, steps)) });

/** The steps of a straight path of `length` moves. */
const line = ({ lattice }: RouterContext, layerSlot: number, [ix, iy]: readonly [number, number], [dx, dy]: readonly [number, number], length: number): PathStep[] =>
  Array.from({ length: length + 1 }, (_, i) => ({ layerSlot, column: columnOf(lattice, ix + i * dx, iy + i * dy) }));

/** Every counter, in a fixed order. */
function counters({ profiles, lattice, access, occupancy }: RouterContext): number[] {
  const columns = Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column);
  return [
    ...profiles.wire.flatMap(({ id }) => lattice.layers.flatMap((_, slot) => columns.map((column) => occupancy.wire(id, slot, column)))),
    ...profiles.via.flatMap(({ id }) => columns.map((column) => occupancy.via(id, column))),
    ...access.entries.map(({ id }) => occupancy.entry(id)),
  ];
}

describe('toWiring', () => {
  const context = contextOf(readFixture('router/search/necked.dsn'));
  const { board, lattice, access } = context;
  const A = netNamed(board, 'A');
  const B = netNamed(board, 'B');
  const at = (ix: number, iy: number) => pointOf(lattice, columnOf(lattice, ix, iy));

  it('gives one wire per run on a layer, with points where it bends, and a via where the layer changes', () => {
    const steps = [
      ...line(context, 0, [40, -60], [1, 0], 5),
      ...line(context, 0, [46, -59], [1, 1], 3),
      ...line(context, 1, [49, -56], [0, 1], 4),
    ];
    expect(toWiring(context, [routed(A, steps)])).toEqual({
      wires: [
        { net: A, layer: 0, width: 2000, points: [at(40, -60), at(45, -60), at(49, -56)], origin: 'router' },
        { net: A, layer: 1, width: 2000, points: [at(49, -56), at(49, -52)], origin: 'router' },
      ],
      vias: [{ net: A, at: at(49, -56), via: 0, origin: 'router' }],
    });
  });

  it('gives an entry segment its own wire and width, and no wire for a path of one step', () => {
    const entry = access.entries.find(({ net }) => net === A);
    if (entry === undefined) throw new Error('net A must have an entry segment');
    const step = { layerSlot: 0, column: entry.column };
    expect(entry.width).toBeLessThan(2000);
    const wire = { net: A, layer: 0, width: entry.width, points: [entry.anchor, entry.end], origin: 'router' };
    expect(toWiring(context, [{ net: A, connections: [connection(A, [step], entry.id)] }])).toEqual({ wires: [wire], vias: [] });
    expect(toWiring(context, [{ net: A, connections: [connection(A, [step], null, entry.id)] }])).toEqual({ wires: [wire], vias: [] });
  });

  it('is in the order of the net ids, and has a via that two connections share once', () => {
    const [a, b] = [routed(A, line(context, 0, [40, -60], [1, 0], 5)), routed(B, line(context, 0, [40, -50], [1, 0], 5))];
    expect(toWiring(context, [b, a])).toEqual(toWiring(context, [a, b]));
    const down = (ix: number): PathStep[] => [...line(context, 0, [ix, -60], [0, 1], 5), { layerSlot: 1, column: columnOf(lattice, ix, -55) }];
    expect(toWiring(context, [routed(A, down(40), down(40))]).vias).toHaveLength(1);
    expect(toWiring(context, [routed(A, down(40), down(60))]).vias).toHaveLength(2);
  });

  it('throws for an entry segment that does not exist', () => {
    expect(() => toWiring(context, [{ net: A, connections: [connection(A, [], access.entries.length)] }])).toThrow(RangeError);
  });
});

describe('the counters around one routed net', () => {
  const context = contextOf(readFixture('router/search/crossing.dsn'));
  const { board, lattice, occupancy } = context;
  const A = netNamed(board, 'A');

  it('keep wires of the finest class k nodes away from a wire on its layer, and vias further away on any', () => {
    expect([lattice.pitch, lattice.k]).toEqual([1017, 4]);
    const wire = routed(A, line(context, 0, [30, -50], [1, 0], 30));
    occupancy.stamp(wire);
    const firstFree = (count: (column: number) => number): number => Array.from({ length: 20 }, (_, i) => i).findIndex((i) => count(columnOf(lattice, 45, -50 + i)) === 0);
    expect(firstFree((column) => occupancy.wire(0, 0, column))).toBe(4);
    expect(firstFree((column) => occupancy.wire(0, 1, column))).toBe(0);
    // rho(1000 + 3000 + 2000 + 2) is 6045.
    expect(firstFree((column) => occupancy.via(0, column))).toBe(6);
    occupancy.unstamp(wire);
  });

  it('keep wires and vias away from a via on every layer', () => {
    const via = routed(A, [0, 1].map((layerSlot) => ({ layerSlot, column: columnOf(lattice, 50, -50) })));
    occupancy.stamp(via);
    const blocked = (count: (column: number) => number): number => Array.from({ length: 20 }, (_, i) => count(columnOf(lattice, 50 + i, -50))).filter((n) => n > 0).length;
    expect([0, 1].map((slot) => blocked((column) => occupancy.wire(0, slot, column)))).toEqual([6, 6]);
    expect(blocked((column) => occupancy.via(0, column))).toBe(8);
    occupancy.unstamp(via);
  });

  it('throw for a place that does not exist', () => {
    const size = lattice.nx * lattice.ny;
    for (const read of [() => occupancy.wire(1, 0, 0), () => occupancy.wire(0, 2, 0), () => occupancy.wire(0, 0, size), () => occupancy.via(0, -1), () => occupancy.entry(0)]) {
      expect(read).toThrow(RangeError);
    }
  });
});

describe('crossing diagonals of two nets', () => {
  it.each([
    ['at the pitch of the rules', Infinity],
    ['at a pitch much coarser than width + clearance', 60],
  ])('are never both legal %s', (_name, maxLatticeNodes) => {
    const context = contextOf(readFixture('router/search/crossing.dsn'), { maxLatticeNodes });
    const { board, lattice, occupancy } = context;
    const [ix, iy] = [lattice.ix0 + Math.floor(lattice.nx / 2), lattice.iy0 + Math.floor(lattice.ny / 2)];
    for (const layerSlot of [0, 1]) {
      const rising = routed(netNamed(board, 'A'), line(context, layerSlot, [ix, iy], [1, 1], 1));
      occupancy.stamp(rising);
      const ends = line(context, layerSlot, [ix, iy + 1], [1, -1], 1).map(({ column }) => occupancy.wire(0, layerSlot, column));
      expect(ends).toEqual([1, 1]);
      occupancy.unstamp(rising);
    }
  });
});

it('counts for an entry segment what leaves its real copper less than the clearance and the guard', () => {
  const context = contextOf(readFixture('router/search/necked.dsn'));
  const { board, access, occupancy } = context;
  const [A, B] = [netNamed(board, 'A'), netNamed(board, 'B')];
  // Pad b1 is to the right of a1, so this segment is the nearest to those of b1.
  const own = access.entries.filter(({ net }) => net === A).reduce((best, entry) => (entry.end.x > best.end.x ? entry : best));
  const gapTo = ({ anchor, end, width }: EntrySegment): number => gap(capsule(anchor, end, width / 2), capsule(own.anchor, own.end, own.width / 2));
  occupancy.stamp({ net: A, connections: [connection(A, [{ layerSlot: 0, column: own.column }], own.id)] });
  const others = access.entries.filter(({ net }) => net === B);
  expect(others.map(({ id }) => occupancy.entry(id))).toEqual(others.map((entry) => (gapTo(entry) < 2000 + GUARD ? 1 : 0)));
  expect(new Set(others.map(({ id }) => occupancy.entry(id)))).toEqual(new Set([0, 1]));
  // Its own segments are not foreign to it.
  expect(occupancy.entry(own.id)).toBe(0);
  expect(occupancy.wire(0, 0, own.column)).toBe(1);
});

/** A walk of straight runs and vias that stays on the lattice and may go back on itself, from an entry segment of the net if it has any. */
function randomConnection({ lattice, access }: RouterContext, net: NetId, random: (bound: number) => number): RoutedConnection {
  const { nx, ny, layers } = lattice;
  const own = access.entries.filter((entry) => entry.net === net);
  const entry = random(3) === 0 ? undefined : own[random(Math.max(1, own.length))];
  let layerSlot = entry === undefined ? random(layers.length) : layers.indexOf(entry.layer);
  let column = entry?.column ?? random(nx * ny);
  const steps = [{ layerSlot, column }];
  for (let run = 0; run < 6; run++) {
    const [dx, dy] = ([[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]] as const)[random(8)] ?? [0, 0];
    for (let move = random(12); move > 0; move--) {
      const [x, y] = [(column % nx) + dx, Math.floor(column / nx) + dy];
      if (x < 0 || x >= nx || y < 0 || y >= ny) break;
      column = y * nx + x;
      steps.push({ layerSlot, column });
    }
    if (random(3) === 0 && layers.length > 1) {
      layerSlot = (layerSlot + 1 + random(layers.length - 1)) % layers.length;
      steps.push({ layerSlot, column });
    }
  }
  return connection(net, steps, entry?.id ?? null, random(4) === 0 ? (own[random(Math.max(1, own.length))]?.id ?? null) : null);
}

/** The copper of a net, step by step. */
function shapesOf({ rules, lattice, access }: RouterContext, { net, connections }: RoutedNet): { layer: number | null; kind: 'wire' | 'via'; shape: Shape }[] {
  return connections.flatMap(({ steps, startEntry, endEntry }) => [
    ...steps.slice(1).map((step, index) => {
      const [from, to] = [pointOf(lattice, steps[index]?.column ?? -1), pointOf(lattice, step.column)];
      return steps[index]?.layerSlot === step.layerSlot
        ? { layer: lattice.layers[step.layerSlot] ?? -1, kind: 'wire' as const, shape: capsule(from, to, rules.wireWidth(net) / 2) }
        : { layer: null, kind: 'via' as const, shape: circle(to, rules.viaDiameter(net) / 2) };
    }),
    ...[startEntry, endEntry].flatMap((id) => {
      const entry = id === null ? undefined : access.entries[id];
      return entry === undefined ? [] : [{ layer: entry.layer, kind: 'wire' as const, shape: capsule(entry.anchor, entry.end, entry.width / 2) }];
    }),
  ]);
}

/** What `counters` must be when these nets are stamped, by the legality rule at each place. */
function expectedCounters(context: RouterContext, nets: readonly RoutedNet[]): number[] {
  const { board, rules, profiles, lattice, access } = context;
  const points = Array.from({ length: lattice.nx * lattice.ny }, (_, column) => pointOf(lattice, column));
  const copper = nets.map((net) => ({ net: net.net, shapes: shapesOf(context, net) }));
  const probe = (kind: 'wire' | 'via', net: NetId, radius: number, probeLayer: number | null): number[] => {
    const near = copper.map((other) =>
      other.shapes
        .filter(({ layer }) => probeLayer === null || layer === null || layer === probeLayer)
        .map(({ shape, kind: otherKind }) => ({
          shape,
          reach: rho(radius + shape.radius + rules.required({ kind, net }, { kind: otherKind, net: other.net }) + GUARD, lattice.pitch) - EPS,
        })),
    );
    return points.map((point) => near.filter((shapes) => shapes.some(({ shape, reach }) => pointSkeletonDistance(point, shape.skeleton) < reach)).length);
  };
  const netWith = (profileOf: (net: NetId) => number, id: number): NetId => board.nets.findIndex((net) => profileOf(net.id) === id);
  return [
    ...profiles.wire.flatMap(({ id, width }) => lattice.layers.flatMap((layer) => probe('wire', netWith(profiles.wireOf, id), width / 2, layer))),
    ...profiles.via.flatMap(({ id, diameter }) => probe('via', netWith(profiles.viaOf, id), diameter / 2, null)),
    ...access.entries.map((entry) => {
      const segment = capsule(entry.anchor, entry.end, entry.width / 2);
      const isNear = (other: (typeof copper)[number]): boolean =>
        other.shapes.some(
          ({ layer, shape, kind }) =>
            (layer === null || layer === entry.layer) &&
            gap(segment, shape) < rules.required({ kind: 'wire', net: entry.net }, { kind, net: other.net }) + GUARD - EPS,
        );
      return copper.filter((other) => other.net !== entry.net && isNear(other)).length;
    }),
  ];
}

/** The first place where two lists differ. Short, unlike what `toEqual` reports on arrays of this size. */
function difference(actual: readonly number[], expected: readonly number[]): { index: number; actual: number | undefined; expected: number | undefined } | null {
  const index = Array.from({ length: Math.max(actual.length, expected.length) }, (_, i) => i).find((i) => actual[i] !== expected[i]);
  return index === undefined ? null : { index, actual: actual[index], expected: expected[index] };
}

it('counts every via of a net when rounding puts a row of nodes at the limit of the reach of one', () => {
  // A via keeps others 12499.99999999996 units away, and these two are 25 rows of 500 units apart.
  const context = contextOf(`(pcb limit (resolution um 10) (unit um)
    (structure (layer F (type signal)) (layer B (type signal)) (boundary (path pcb 0 0 49000 8000 49000 8000 55000 0 55000 0 49000)) (via V) (rule (width 100) (clearance 96.6)))
    (placement (component I (place J1 0 0 front 0)))
    (library (image I (pin P 1 6500 50000) (pin P 2 6500 54000) (pin P 3 7500 50000) (pin P 4 7500 54000))
      (padstack P (shape (circle F 400))) (padstack V (shape (circle F 1152.7)) (shape (circle B 1152.7))))
    (network (net A (pins J1-1 J1-2)) (net B (pins J1-3 J1-4))) (wiring))`);
  const { board, lattice, occupancy } = context;
  expect(lattice.pitch).toBe(500);
  const via = (ix: number, iy: number): PathStep[] => [0, 1].map((layerSlot) => ({ layerSlot, column: columnOf(lattice, ix, iy) }));
  const net = routed(netNamed(board, 'A'), via(20, 1024), via(80, 1049));
  occupancy.stamp(net);
  expect(occupancy.via(0, columnOf(lattice, 80, 1049))).toBe(1);
  expect(difference(counters(context), expectedCounters(context, [net]))).toBeNull();
});

describe('random nets on random boards', () => {
  const cases = STACKS.flatMap((stack, index) => [
    { name: stack.join('-'), stack, seed: 20261217 + index, maxLatticeNodes: 3000 * stack.length, runs: 3 },
    { name: `${stack.join('-')} coarse`, stack, seed: 4711 + index, maxLatticeNodes: 150 * stack.length, runs: 10 },
  ]);

  it.each(cases)('count by the legality rule, and go back to what they were: $name', ({ stack, seed, maxLatticeNodes, runs }) => {
    const random = generator(seed);
    let most = 0;
    let entries = 0;
    for (let run = 0; run < runs; run++) {
      const context = contextOf(randomDsn(stack, random), { ...RANDOM_OPTIONS, maxLatticeNodes });
      const { board, profiles, access, occupancy } = context;
      const nets = board.nets
        .filter(({ id }) => profiles.wireOf(id) >= 0)
        .map(({ id }): RoutedNet => ({ net: id, connections: Array.from({ length: 1 + random(3) }, () => randomConnection(context, id, random)) }));
      const before = nets.map((net) => {
        const counts = counters(context);
        occupancy.stamp(net);
        return counts;
      });
      const stamped = counters(context);
      expect(difference(stamped, expectedCounters(context, nets))).toBeNull();
      most = stamped.reduce((max, count) => Math.max(max, count), most);
      entries += access.entries.filter(({ id }) => occupancy.entry(id) > 0).length;

      const [first, ...rest] = nets;
      if (first === undefined) throw new Error('the board must have nets');
      occupancy.unstamp(first);
      expect(difference(counters(context), expectedCounters(context, rest))).toBeNull();
      occupancy.stamp(first);
      for (const [index, net] of [...nets.entries()].reverse()) {
        occupancy.unstamp(net);
        expect(difference(counters(context), before[index] ?? [])).toBeNull();
      }
      expect(counters(context).every((count) => count === 0)).toBe(true);
    }
    expect(most).toBeGreaterThan(1);
    expect(entries).toBeGreaterThan(0);
  }, 60_000);
});

it('takes 4 bytes per node and wire profile with the owner, and as many per column and via profile, which leaves 2 for the history', () => {
  const { board, rules, profiles, lattice, access } = contextOf(randomDsn(STACKS[1] ?? [], generator(7)), RANDOM_OPTIONS);
  const columns = lattice.nx * lattice.ny;
  let bytes = 0;
  const counted = <T extends Int16ArrayConstructor | Int32ArrayConstructor | Uint16ArrayConstructor>(original: T): T =>
    new Proxy(original, {
      construct(target, [length]: [number]) {
        const array = new target(length);
        bytes += array.byteLength;
        return array;
      },
    });
  vi.stubGlobal('Int16Array', counted(Int16Array));
  vi.stubGlobal('Uint16Array', counted(Uint16Array));
  try {
    createOccupancy(board, rules, profiles, buildStaticMaps(board, rules, profiles, lattice), access);
  } finally {
    vi.unstubAllGlobals();
  }
  expect([profiles.wire.length, profiles.via.length, lattice.layers.length]).toEqual([3, 4, 2]);
  expect(bytes).toBe(columns * (4 * 3 * 2 + 4 * 4) + 2 * access.entries.length);
});
