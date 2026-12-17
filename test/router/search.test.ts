import { describe, expect, it, vi } from 'vitest';
import { verifySes } from '../../src/api.js';
import { sqDist } from '../../src/geom/point.js';
import type { NetId } from '../../src/model/board.js';
import type { RouterContext } from '../../src/router/context.js';
import { columnOf, pointOf } from '../../src/router/lattice.js';
import { type RoutedConnection, type RoutedNet, toWiring } from '../../src/router/routed.js';
import { type CostModel, type Endpoint, HARD_BLOCK, type SearchRequest, findPath } from '../../src/router/search.js';
import { viaLegal, wireLegal } from '../../src/router/static-maps.js';
import { writeSes } from '../../src/ses/write.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { RANDOM_OPTIONS, STACKS, contextOf, endpointsOf, generator, netNamed, padNamed, randomDsn } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

type Window = SearchRequest['window'];

const everywhere = ({ lattice: { ix0, iy0, nx, ny } }: RouterContext): Window => ({ ix0, iy0, ix1: ix0 + nx - 1, iy1: iy0 + ny - 1 });
const crossing = (): RouterContext => contextOf(readFixture('router/search/crossing.dsn'));
const nodeAt = ({ lattice }: RouterContext, layerSlot: number, ix: number, iy: number): Endpoint => ({ kind: 'node', layerSlot, column: columnOf(lattice, ix, iy) });

/** The request to connect two pads by their pin names, anywhere on the board. */
function between(context: RouterContext, from: string, to: string): SearchRequest {
  const [source, target] = [padNamed(context.board, from), padNamed(context.board, to)];
  return {
    net: source.net ?? -1,
    sources: endpointsOf(context, source.id),
    targets: endpointsOf(context, target.id),
    window: everywhere(context),
    maxExpansions: Infinity,
  };
}

function found(context: RouterContext, request: SearchRequest, cost: CostModel = HARD_BLOCK): RoutedConnection {
  const { connection } = findPath(context, request, cost);
  if (connection === null) throw new Error('there must be a path');
  return connection;
}

/** What a connection costs, step by step. */
function costOf(context: RouterContext, { net, steps, startEntry, endEntry }: RoutedConnection, cost: CostModel): number {
  const { profiles, lattice, access, occupancy } = context;
  const wire = (layerSlot: number, column: number): number => occupancy.wire(profiles.wireOf(net), layerSlot, column);
  const entries = [startEntry, endEntry].reduce<number>((sum, id) => {
    const entry = id === null ? undefined : access.entries[id];
    return entry === undefined ? sum : sum + cost.step(Math.ceil((10 * Math.sqrt(sqDist(entry.anchor, entry.end))) / lattice.pitch), occupancy.entry(entry.id), 0);
  }, 0);
  return steps.reduce((sum, { layerSlot, column }, index) => {
    const before = steps[index - 1];
    if (before === undefined) return steps.length === 1 ? sum : sum + cost.step(10, wire(layerSlot, column), 0);
    if (before.layerSlot !== layerSlot) return sum + cost.step(cost.via, Math.max(wire(layerSlot, column), occupancy.via(profiles.viaOf(net), column)), 0);
    const { x, y } = pointOf(lattice, column);
    const from = pointOf(lattice, before.column);
    return sum + cost.step(x !== from.x && y !== from.y ? 14 : 10, wire(layerSlot, column), 0);
  }, entries);
}

describe('a search on an empty board', () => {
  const context = crossing();
  const { board, lattice } = context;
  const A = netNamed(board, 'A');
  const request = (sources: Endpoint[], targets: Endpoint[]): SearchRequest => ({ net: A, sources, targets, window: everywhere(context), maxExpansions: Infinity });

  it('goes straight, then at 45°, with no more nodes than that takes', () => {
    const { steps, startEntry, endEntry, planeDrop } = found(context, request([nodeAt(context, 0, 30, -30)], [nodeAt(context, 0, 40, -27)]));
    expect([steps.length, startEntry, endEntry, planeDrop]).toEqual([11, null, null, false]);
    expect(costOf(context, { net: A, steps, startEntry, endEntry, planeDrop }, HARD_BLOCK)).toBe(10 + 7 * 10 + 3 * 14);
  });

  it('starts at the nearest source and ends at the nearest target', () => {
    const { steps } = found(
      context,
      request([nodeAt(context, 0, 20, -50), nodeAt(context, 0, 45, -50)], [nodeAt(context, 0, 80, -50), nodeAt(context, 0, 50, -50), nodeAt(context, 1, 46, -50)]),
    );
    expect(steps).toEqual([45, 46, 47, 48, 49, 50].map((ix) => ({ layerSlot: 0, column: columnOf(lattice, ix, -50) })));
  });

  it('takes one via to a target on the other layer', () => {
    const { steps } = found(context, request([nodeAt(context, 0, 30, -30)], [nodeAt(context, 1, 40, -30)]));
    expect(steps).toHaveLength(12);
    expect(steps.filter(({ layerSlot }, index) => layerSlot !== (steps[index - 1]?.layerSlot ?? 0))).toHaveLength(1);
  });

  it('joins a source and a target at the same node without a wire, also where no wire may be', () => {
    const corner = { layerSlot: 0, column: 0 };
    expect(wireLegal(context.maps, A, 0, 0, 0)).toBe(false);
    const { connection, expansions } = findPath(context, request([{ kind: 'node', ...corner }], [{ kind: 'node', ...corner }]), HARD_BLOCK);
    expect([connection?.steps, expansions]).toEqual([[corner], 0]);
    if (connection !== null) expect(toWiring(context, [{ net: A, connections: [connection] }])).toEqual({ wires: [], vias: [] });
  });

  it('finds nothing from or to a node where no wire may be, or without endpoints', () => {
    const [corner, middle] = [nodeAt(context, 0, lattice.ix0, lattice.iy0), nodeAt(context, 0, 30, -30)];
    expect(findPath(context, request([corner], [middle]), HARD_BLOCK)).toEqual({ connection: null, expansions: 0 });
    expect(findPath(context, { ...request([middle], [corner]), maxExpansions: 500 }, HARD_BLOCK).connection).toBeNull();
    expect(findPath(context, request([], [middle]), HARD_BLOCK)).toEqual({ connection: null, expansions: 0 });
    expect(findPath(context, request([middle], []), HARD_BLOCK)).toEqual({ connection: null, expansions: 0 });
  });

  it('throws for an endpoint that does not exist or is of another net', () => {
    const middle = nodeAt(context, 0, 30, -30);
    const columns = lattice.nx * lattice.ny;
    for (const wrong of [{ kind: 'node', layerSlot: 2, column: 0 }, { kind: 'node', layerSlot: 0, column: columns }, { kind: 'entry', entry: 0 }] as const) {
      expect(() => findPath(context, request([middle], [wrong]), HARD_BLOCK)).toThrow(RangeError);
    }
    const necked = contextOf(readFixture('router/search/necked.dsn'));
    const ofB = necked.access.entries.find(({ net }) => net === netNamed(necked.board, 'B'))?.id ?? -1;
    expect(() => findPath(necked, { ...between(necked, 'a1', 'a2'), sources: [{ kind: 'entry', entry: ofB }] }, HARD_BLOCK)).toThrow(/of net/);
  });
});

describe('a via that a wire wider than it must leave on the other layer', () => {
  // Wires of A are 1 mm wide, and its vias 0.4 mm. At y = -2 mm, net B has an input wire on the back.
  const dsn = `(pcb wide (resolution um 10) (unit um)
    (structure (layer F (type signal)) (layer B (type signal)) (boundary (path pcb 0 0 0 9000 0 9000 -9000 0 -9000 0 0)) (via V) (rule (width 1000) (clearance 200)))
    (placement (component I (place J1 0 0 front 0)))
    (library (image I (pin P 1 1000 -8000) (pin P 2 8000 -8000) (pin P 3 1000 -2000) (pin P 4 8000 -2000))
      (padstack P (shape (circle B 400))) (padstack V (shape (circle F 400)) (shape (circle B 400))))
    (network (net A (pins J1-1 J1-2)) (net B (pins J1-3 J1-4))) (wiring (wire (path B 200 1000 -2000 8000 -2000)(net B))))`;
  const context = contextOf(dsn);
  const { board, lattice, maps, occupancy } = context;
  const [A, B] = [netNamed(board, 'A'), netNamed(board, 'B')];
  const ix = Math.round(45_000 / lattice.pitch);
  const rows = Array.from({ length: lattice.ny }, (_, row) => lattice.iy0 + row);
  const viaAt = (iy: number): RoutedConnection | null =>
    findPath(
      context,
      { net: A, sources: [nodeAt(context, 0, ix, iy)], targets: [nodeAt(context, 1, ix, iy)], window: { ix0: ix, iy0: iy, ix1: ix, iy1: iy }, maxExpansions: Infinity },
      HARD_BLOCK,
    ).connection;

  it('needs the room of the wire there beside fixed copper', () => {
    const onlyVia = rows.filter((iy) => viaLegal(maps, A, 0, columnOf(lattice, ix, iy)) && !wireLegal(maps, A, 0, 1, columnOf(lattice, ix, iy)) && wireLegal(maps, A, 0, 0, columnOf(lattice, ix, iy)));
    expect(onlyVia.length).toBeGreaterThan(0);
    expect(onlyVia.map(viaAt)).toEqual(onlyVia.map(() => null));
  });

  it('needs the room of the wire there beside a routed net', () => {
    const middle = Math.round(-55_000 / lattice.pitch);
    expect(viaAt(middle)?.steps).toHaveLength(2);
    // At 45°: the rows beside a horizontal wire are either too close for the via as well, or far enough for the wire.
    const steps = [-4, -3, -2, -1, 0, 1, 2].map((i) => ({ layerSlot: 1, column: columnOf(lattice, ix + i, middle + i) }));
    occupancy.stamp({ net: B, connections: [{ net: B, steps, startEntry: null, endEntry: null, planeDrop: false }] });
    const onlyVia = rows.filter((iy) => iy > middle && iy < middle + 12 && occupancy.via(0, columnOf(lattice, ix, iy)) === 0 && occupancy.wire(0, 1, columnOf(lattice, ix, iy)) > 0);
    expect(onlyVia.length).toBeGreaterThan(0);
    expect(onlyVia.map(viaAt)).toEqual(onlyVia.map(() => null));
  });
});

describe('the limits of a search', () => {
  const context = crossing();
  const A = between(context, 'a1', 'a2');
  const B = between(context, 'b1', 'b2');
  // A wall of net B down to 1.5 mm from the bottom, on both layers.
  const wall = ([0, 1] as const).map((slot): RoutedConnection => ({
    net: B.net,
    steps: Array.from({ length: 85 }, (_, i) => ({ layerSlot: slot, column: columnOf(context.lattice, 50, -2 - i) })),
    startEntry: null,
    endEntry: null,
    planeDrop: false,
  }));
  context.occupancy.stamp({ net: B.net, connections: wall });

  it('keep the path inside the window, and a wider window lets it go around', () => {
    const narrow = { ...A, window: { ix0: 5, iy0: -70, ix1: 92, iy1: -30 } };
    expect(findPath(context, narrow, HARD_BLOCK).connection).toBeNull();
    const window = { ix0: 5, iy0: -96, ix1: 92, iy1: -30 };
    const { steps } = found(context, { ...A, window });
    const nodes = steps.map(({ column }) => pointOf(context.lattice, column)).map(({ x, y }) => [x / context.lattice.pitch, y / context.lattice.pitch] as const);
    expect(Math.min(...nodes.map(([, iy]) => iy))).toBeLessThan(-86);
    for (const [ix = 0, iy = 0] of nodes) expect(ix >= window.ix0 && ix <= window.ix1 && iy >= window.iy0 && iy <= window.iy1).toBe(true);
  });

  it('leave out endpoints that are not in the window, limits included', () => {
    const [from, to] = [nodeAt(context, 0, 20, -50), nodeAt(context, 0, 30, -50)];
    const search = (ix0: number, ix1: number): RoutedConnection | null =>
      findPath(context, { ...A, sources: [from], targets: [to], window: { ix0, iy0: -50, ix1, iy1: -50 } }, HARD_BLOCK).connection;
    expect(search(20, 30)?.steps).toHaveLength(11);
    expect([search(21, 30), search(20, 29), search(31, 20), search(1000, 2000)]).toEqual([null, null, null, null]);
  });

  it('clip a window that is larger than the lattice', () => {
    const window = { ix0: -Infinity, iy0: -Infinity, ix1: Infinity, iy1: Infinity };
    expect(findPath(context, { ...A, window }, HARD_BLOCK)).toEqual(findPath(context, A, HARD_BLOCK));
  });

  it('stop it at the greatest number of expansions', () => {
    const { connection, expansions } = findPath(context, A, HARD_BLOCK);
    expect(connection).not.toBeNull();
    expect(expansions).toBeGreaterThan(1000);
    expect(findPath(context, { ...A, maxExpansions: expansions }, HARD_BLOCK)).toEqual({ connection, expansions });
    for (const maxExpansions of [expansions - 1, 10, 0]) {
      expect(findPath(context, { ...A, maxExpansions }, HARD_BLOCK)).toEqual({ connection: null, expansions: maxExpansions });
    }
  });
});

/** Routes a net pad by pad: each is joined to the copper of those before. Returns what it found, and whether that is all. */
function grow(context: RouterContext, net: NetId): { routed: RoutedNet; linked: number[] } {
  const [first = -1, ...rest] = context.board.nets[net]?.pads ?? [];
  const connections: RoutedConnection[] = [];
  const linked = [first];
  for (const pad of rest) {
    const sources = [
      ...linked.flatMap((id) => endpointsOf(context, id)),
      ...connections.flatMap(({ steps }) => steps.map((step): Endpoint => ({ kind: 'node', ...step }))),
    ];
    const { connection } = findPath(context, { net, sources, targets: endpointsOf(context, pad), window: everywhere(context), maxExpansions: Infinity }, HARD_BLOCK);
    if (connection === null) continue;
    connections.push(connection);
    linked.push(pad);
  }
  return { routed: { net, connections }, linked };
}

describe('from DSN to SES', () => {
  it.each(['crossing', 'necked'])('routes %s without a violation', (name) => {
    const dsn = readFixture(`router/search/${name}.dsn`);
    const context = contextOf(dsn);
    const routed = context.board.nets.map(({ id }) => {
      const { routed: net } = grow(context, id);
      context.occupancy.stamp(net);
      return net;
    });
    const wiring = toWiring(context, routed);
    const report = verifySes(dsn, writeSes(context.board, wiring));
    expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
    if (name === 'crossing') expect(wiring.vias).toHaveLength(2);
    else expect(wiring.wires.filter(({ width }) => width < 2000).length).toBeGreaterThanOrEqual(2);
  });
});

it('takes 5 bytes per node of the window, of the 7 that are allowed', () => {
  const context = crossing();
  let bytes = 0;
  const counted = <T extends Uint8ArrayConstructor | Uint32ArrayConstructor>(original: T): T =>
    new Proxy(original, {
      construct(target, [length]: [number]) {
        const array = new target(length);
        bytes += array.byteLength;
        return array;
      },
    });
  vi.stubGlobal('Uint8Array', counted(Uint8Array));
  vi.stubGlobal('Uint32Array', counted(Uint32Array));
  try {
    found(context, between(context, 'a1', 'a2'));
  } finally {
    vi.unstubAllGlobals();
  }
  expect(bytes).toBe(5 * 2 * context.lattice.nx * context.lattice.ny);
});

/** Foreign copper at a price, like the one that negotiation uses. */
const PRICED: CostModel = { via: 70, step: (base, occupancy) => base * (1 + 3 * occupancy) };

it('gives every entry segment a base cost, however short, so that a price can be a multiple of it', () => {
  // The pad is 15 um from a node, and the pitch is 406.5 um.
  const context = contextOf(`(pcb short (resolution um 10) (unit um)
    (structure (layer F (type signal)) (boundary (path pcb 0 0 0 12000 0 12000 12000 0 12000 0 0)) (via V) (rule (width 800) (clearance 800)))
    (placement (component I (place J1 0 0 front 0)))
    (library (image I (pin P 1 4080 4065) (pin P 2 8130 8130)) (padstack P (shape (circle F 20))) (padstack V (shape (circle F 800))))
    (network (net A (pins J1-1 J1-2))) (wiring))`);
  const { lattice, access } = context;
  const short = access.entries.find(({ anchor, end }) => sqDist(anchor, end) === 150 ** 2);
  if (short === undefined) throw new Error('the pad must have an entry segment of 15 um');
  expect(lattice.pitch).toBe(4065);
  const end: Endpoint = { kind: 'entry', entry: short.id };
  const bases: number[] = [];
  const request: SearchRequest = { net: short.net, sources: [end], targets: [{ kind: 'node', layerSlot: 0, column: short.column }], window: everywhere(context), maxExpansions: Infinity };
  const step = (base: number): number => {
    bases.push(base);
    return base;
  };
  findPath(context, request, { via: 200, step });
  expect(Math.min(...bases)).toBe(1);
});

/** The cost of the cheapest connection, by relaxing every step in the lattice until nothing changes. Infinity if there is none. */
function cheapest(context: RouterContext, { net, sources, targets }: SearchRequest, cost: CostModel): number {
  const { profiles, lattice, maps, access, occupancy } = context;
  const { nx, ny, layers } = lattice;
  const [wireProfile, viaProfile] = [profiles.wireOf(net), profiles.viaOf(net)];
  const step = (base: number, slot: number, column: number): number =>
    wireLegal(maps, net, wireProfile, slot, column) ? cost.step(base, occupancy.wire(wireProfile, slot, column), 0) : Infinity;
  const ends = (endpoints: readonly Endpoint[]): { key: number; price: number }[] =>
    endpoints.map((endpoint) => {
      if (endpoint.kind === 'node') return { key: endpoint.layerSlot * nx * ny + endpoint.column, price: 0 };
      const entry = access.entries[endpoint.entry];
      if (entry === undefined) throw new Error('there must be such an entry segment');
      const base = Math.ceil((10 * Math.sqrt(sqDist(entry.anchor, entry.end))) / lattice.pitch);
      return { key: layers.indexOf(entry.layer) * nx * ny + entry.column, price: cost.step(base, occupancy.entry(entry.id), 0) };
    });
  const costs = new Array<number>(layers.length * nx * ny).fill(Infinity);
  const [from, to] = [ends(sources), ends(targets)];
  for (const { key, price } of from) costs[key] = Math.min(costs[key] ?? Infinity, price + step(10, Math.floor(key / (nx * ny)), key % (nx * ny)));
  for (let changed = true; changed; ) {
    changed = false;
    costs.forEach((here, key) => {
      if (here === Infinity) return;
      const [slot, column] = [Math.floor(key / (nx * ny)), key % (nx * ny)];
      const [x, y] = [column % nx, Math.floor(column / nx)];
      const relax = (next: number, price: number): void => {
        if (here + price >= (costs[next] ?? 0)) return;
        costs[next] = here + price;
        changed = true;
      };
      for (const dx of [-1, 0, 1]) {
        for (const dy of [-1, 0, 1]) {
          if ((dx === 0 && dy === 0) || x + dx < 0 || x + dx >= nx || y + dy < 0 || y + dy >= ny) continue;
          relax(key + dy * nx + dx, step(dx !== 0 && dy !== 0 ? 14 : 10, slot, column + dy * nx + dx));
        }
      }
      if (!viaLegal(maps, net, viaProfile, column)) return;
      layers.forEach((_, other) => {
        if (other === slot || !wireLegal(maps, net, wireProfile, other, column)) return;
        relax(other * nx * ny + column, cost.step(cost.via, Math.max(occupancy.via(viaProfile, column), occupancy.wire(wireProfile, other, column)), 0));
      });
    });
  }
  const meetings = from.flatMap((source) => to.filter(({ key }) => key === source.key).map(({ price }) => source.price + price));
  return Math.min(...meetings, ...to.map(({ key, price }) => (costs[key] ?? Infinity) + price));
}

describe('random boards', () => {
  const cases = STACKS.map((stack, index) => ({ name: stack.join('-'), stack, seed: 20261217 + index }));

  it.each(cases)('are routed without a violation: $name', ({ stack, seed }) => {
    const random = generator(seed);
    const seen = { connections: 0, missing: 0, necked: 0, vias: 0 };
    for (let run = 0; run < 12; run++) {
      const dsn = randomDsn(stack, random);
      const context = contextOf(dsn, RANDOM_OPTIONS);
      const { board, profiles, access, occupancy } = context;
      const results = board.nets.filter(({ id }) => profiles.wireOf(id) >= 0).map(({ id }) => {
        const result = grow(context, id);
        occupancy.stamp(result.routed);
        return result;
      });
      // A net that is routed again, against all others.
      const again = results[random(results.length)];
      if (again !== undefined) {
        occupancy.unstamp(again.routed);
        Object.assign(again, grow(context, again.routed.net));
        occupancy.stamp(again.routed);
      }
      const wiring = toWiring(context, results.map(({ routed }) => routed));
      expect(verifyBoard(board, wiring, RANDOM_OPTIONS).routerIntroduced).toEqual([]);
      const report = verifySes(dsn, writeSes(board, wiring), RANDOM_OPTIONS);
      expect(report.routerIntroduced).toEqual([]);
      for (const { routed, linked } of results) {
        const together = report.nets[routed.net]?.components.some(({ pads }) => linked.every((pad) => pads.includes(pad)));
        expect(together).toBe(true);
        seen.connections += routed.connections.length;
        seen.missing += (board.nets[routed.net]?.pads.length ?? 0) - linked.length;
        for (const { startEntry, endEntry } of routed.connections) {
          for (const id of [startEntry, endEntry]) if (id !== null && (access.entries[id]?.width ?? 0) < (profiles.wire[profiles.wireOf(routed.net)]?.width ?? 0)) seen.necked += 1;
        }
      }
      seen.vias += wiring.vias.length;
    }
    expect(seen.connections).toBeGreaterThan(60);
    // Some pads stay unrouted, so there is enough copper for nets to be in the way of each other.
    expect(seen.missing).toBeGreaterThan(0);
    expect(seen.necked).toBeGreaterThan(0);
    if (stack.length > 1) expect(seen.vias).toBeGreaterThan(0);
  }, 120_000);

  it.each(cases)('are searched for the cheapest connection, the same one every time: $name', ({ stack, seed }) => {
    const random = generator(seed + 100);
    const seen = { found: 0, none: 0, priced: 0 };
    for (let run = 0; run < 6; run++) {
      const dsn = randomDsn(stack, random);
      const options = { ...RANDOM_OPTIONS, maxLatticeNodes: 2500 * stack.length };
      const [context, twin] = [contextOf(dsn, options), contextOf(dsn, options)];
      for (const { id, pads } of context.board.nets.filter(({ id: net }) => context.profiles.wireOf(net) >= 0)) {
        const [source = -1, target = -1] = pads;
        const request: SearchRequest = {
          net: id,
          sources: endpointsOf(context, source),
          targets: endpointsOf(context, target),
          window: everywhere(context),
          maxExpansions: Infinity,
        };
        for (const cost of [HARD_BLOCK, PRICED]) {
          const result = findPath(context, request, cost);
          expect(findPath(twin, request, cost)).toEqual(result);
          const { connection } = result;
          const least = cheapest(context, request, cost);
          expect(connection === null ? Infinity : costOf(context, connection, cost)).toBe(least);
          if (connection === null) seen.none += 1;
          else seen.found += 1;
          if (cost === PRICED && connection !== null && costOf(context, connection, HARD_BLOCK) === Infinity) seen.priced += 1;
        }
        const { routed } = grow(context, id);
        for (const { occupancy } of [context, twin]) occupancy.stamp(routed);
      }
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(0);
  }, 120_000);
});
