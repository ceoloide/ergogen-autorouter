import { describe, expect, it } from 'vitest';
import { verifySes } from '../../src/api.js';
import { autoroute } from '../../src/autoroute.js';
import { contains, gap } from '../../src/geom/distance.js';
import { type Point, dot, sqDist } from '../../src/geom/point.js';
import { type Shape, capsule } from '../../src/geom/shapes.js';
import { EPS, GUARD } from '../../src/geom/units.js';
import { type Board, EMPTY_WIRING, type NetId, type Pad, type Wire, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { withoutAdoption } from '../../src/model/normalise.js';
import { type RuleOptions, type Rules, resolveRules } from '../../src/model/rules.js';
import { type Access, type AccessKind, type EntrySegment, buildAccess } from '../../src/router/access.js';
import { withoutCrowdedLandings } from '../../src/router/landing.js';
import { type Lattice, buildLattice, pointOf } from '../../src/router/lattice.js';
import { type Profiles, buildProfiles } from '../../src/router/profiles.js';
import { type StaticMaps, buildStaticMaps, wireLegal } from '../../src/router/static-maps.js';
import { parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import { copperItems } from '../../src/verify/clearance.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { readFixture } from '../helpers/fixtures.js';

interface Setup {
  readonly board: Board;
  readonly rules: Rules;
  readonly profiles: Profiles;
  readonly lattice: Lattice;
  readonly maps: StaticMaps;
  readonly access: Access;
}

function setup(board: Board, options: RuleOptions = {}, k: Lattice['k'] = 4): Setup {
  const rules = resolveRules(board, options);
  const profiles = buildProfiles(board, rules);
  const lattice = buildLattice(board, profiles, { k, maxLatticeNodes: Infinity });
  const maps = buildStaticMaps(board, rules, profiles, lattice);
  return { board, rules, profiles, lattice, maps, access: buildAccess(board, rules, profiles, maps) };
}

const fixture = (name: string): string => readFixture(`router/access/${name}.dsn`);

/** The pad with this pin name. The fixtures have one component. */
function padNamed({ pads }: Board, pin: string): Pad {
  const pad = pads.find((candidate) => candidate.pin === pin);
  if (pad === undefined) throw new Error(`there is no pin ${pin}`);
  return pad;
}

/** The access of one pad of a fixture. */
function accessOf({ board, access }: Setup, pin: string): { pad: Pad; kind: AccessKind | undefined; entries: EntrySegment[]; nodes: number[] } {
  const pad = padNamed(board, pin);
  return {
    pad,
    kind: access.terminals.find((terminal) => terminal.pad === pad.id)?.kind,
    entries: access.entries.filter((entry) => entry.pad === pad.id),
    nodes: [...access.onNet].filter(({ item }) => item.kind === 'pad' && item.index === pad.id).map(({ column }) => column),
  };
}

const copperOn = ({ copper }: Pad, layer: number): Shape[] => copper.filter((piece) => piece.layer === layer).map(({ shape }) => shape);
const isIn = (shapes: readonly Shape[], p: Point): boolean => shapes.some((shape) => contains(shape, p));
/** Whether the circle of this radius around p is in the shape. */
const holds = (shape: Shape, p: Point, radius: number): boolean =>
  Array.from({ length: 240 }, (_, index) => (index * Math.PI) / 120).every((angle) => contains(shape, { x: p.x + radius * Math.cos(angle), y: p.y + radius * Math.sin(angle) }));
/** The distance from p to the farthest point of some shapes. */
const circumradius = (shapes: readonly Shape[], p: Point): number =>
  Math.max(
    ...shapes.flatMap(({ skeleton, radius }) => {
      const points = skeleton.kind === 'point' ? [skeleton.at] : skeleton.kind === 'segment' ? [skeleton.a, skeleton.b] : skeleton.rings.flatMap((ring) => ring.points);
      return points.map((point) => Math.sqrt(sqDist(p, point)) + radius);
    }),
  );

/** Checks that along the line from the centre, the copper ends 10 µm after the anchor and does not come back before the end. */
function expectEdgeAnchor(pad: Pad, { layer, anchor, anchorKind, end }: EntrySegment): void {
  const length = Math.sqrt(sqDist(pad.center, end));
  const anchorAt = dot(pad.center, end, anchor) / length;
  const pointAt = (distance: number): Point => {
    const t = distance / length;
    return { x: pad.center.x + t * (end.x - pad.center.x), y: pad.center.y + t * (end.y - pad.center.y) };
  };
  expect(anchorKind).toBe('edge');
  // The anchor is rounded to the unit grid.
  expect(Math.sqrt(sqDist(anchor, pointAt(anchorAt)))).toBeLessThan(1);
  const inCopper = (distance: number): boolean => isIn(copperOn(pad, layer), pointAt(distance));
  expect(inCopper(anchorAt + 98)).toBe(true);
  if (anchorAt + 102 >= length) return; // The end itself is in the copper.
  expect(Array.from({ length: 20 }, (_, step) => anchorAt + 102 + (step * (length - anchorAt - 102)) / 20).some(inCopper)).toBe(false);
}

const widestOf = (entries: readonly EntrySegment[]): number => Math.max(...entries.map(({ width }) => width));

describe('a pad whose centre is blocked by foreign copper', () => {
  const found = setup(loadBoard(fixture('blocked-center')).board);
  const { pad, kind, entries, nodes } = accessOf(found, 'a1');

  it('gets entry segments from edge anchors only', () => {
    expect([kind, nodes]).toEqual(['necked-edge', []]);
    expect(entries.length).toBeGreaterThan(10);
    expect(new Set(entries.map(({ anchorKind }) => anchorKind))).toEqual(new Set(['edge']));
  });

  it.each([
    ['rectangle', '(rect F.Cu -175 -250 175 250)'],
    ['circle', '(circle F.Cu 350)'],
    ['oval', '(path F.Cu 350 0 -100 0 100)'],
    ['concave polygon', '(polygon F.Cu 0 -175 -250 175 -250 50 0 175 250 -175 250 -175 -250)'],
  ])('is anchored 10 µm inside the edge of a %s, on the line from the centre to the node', (_name, shape) => {
    const { board, access } = setup(loadBoard(fixture('blocked-center').replace('(rect F.Cu -175 -250 175 250)', shape)).board);
    const own = access.entries.filter((entry) => entry.pad === padNamed(board, 'a1').id);
    expect(own.length).toBeGreaterThan(10);
    for (const entry of own) expectEdgeAnchor(padNamed(board, 'a1'), entry);
  });

  it('takes the width that leaves the clearance and the guard to the bar', () => {
    const barEdge = padNamed(found.board, '1').center.x + 6000;
    // There is no room for any wire at the centre.
    expect(pad.center.x - barEdge).toBeLessThan(2000 + GUARD);
    for (const { anchor, end, width } of entries) expect(width).toBe(2 * (Math.min(anchor.x, end.x) - barEdge - 2000 - GUARD));
  });

  it('gives a pad that is free its full-width access', () => {
    expect(accessOf(found, 'a2')).toMatchObject({ kind: 'full-width-center', entries: [] });
    expect(accessOf(found, 'a2').nodes.length).toBeGreaterThan(10);
  });

  it('lists the terminals in pad order, without the pad that has no net', () => {
    expect(found.access.terminals.map(({ pad: id }) => found.board.pads[id]?.pin)).toEqual(['a1', 'b1', 'a2', 'b2']);
  });
});

describe('a pad between others where a wire of the full width fits only beyond their ends', () => {
  const found = setup(loadBoard(fixture('fine-pitch')).board);
  const { kind, entries, nodes } = accessOf(found, 'a1');

  it('gets entry segments of the full width only, though narrower ones would reach nearer nodes', () => {
    // The pads are 500 µm apart and the nodes 101.7 µm, but no node between the neighbours is far enough from both.
    expect([found.lattice.pitch, kind, nodes]).toEqual([1017, 'full-width-center', []]);
    expect(entries.length).toBeGreaterThan(10);
    for (const { anchorKind, width } of entries) expect([anchorKind, width]).toEqual(['center', 2000]);
  });

  it('is routed with wires of the full width only, cleanly', async () => {
    const dsn = fixture('fine-pitch');
    const result = await autoroute(dsn);
    expect([result.status, verifySes(dsn, result.ses).routerIntroduced]).toEqual(['complete', []]);
    const routed = parseSes(result.ses, found.board).content?.routed;
    expect(routed?.wires.length).toBeGreaterThan(0);
    expect(new Set(routed?.wires.map(({ width }) => width))).toEqual(new Set([2000]));
  });
});

describe('a pad between others whose centre is off the lattice, where a wire of the full width fits only far beyond their ends', () => {
  const dsn = fixture('far-full-width');
  const found = setup(loadBoard(dsn).board);
  const { kind, pad, entries, nodes } = accessOf(found, 'a1');

  it('gets straight entry segments of the full width from its centre to nodes past the reach of other entries, and no neck', () => {
    // The pads are 300 µm wide and 500 µm apart, the wires 250 µm wide with 200 µm of clearance: a wire along the axis of
    // the pad leaves 25 µm to spare beside the neighbours. The centre is 31.6 µm from the nearest column of nodes, so a
    // segment to a node passes the ends of the neighbours too close to them unless the node is far enough away.
    expect([found.lattice.pitch, kind, nodes]).toEqual([1144, 'full-width-center', []]);
    expect(entries.length).toBeGreaterThan(10);
    for (const { anchorKind, anchor, width, endsIn } of entries) expect([anchorKind, anchor, width, endsIn]).toEqual(['center', pad.center, 2500, 'node']);
    expect(Math.min(...entries.map(({ anchor, end }) => Math.sqrt(sqDist(anchor, end))))).toBeGreaterThan(15000);
  });

  it.each<RuleOptions>([{ minimums: { width: 250 } }, { minNeckWidth: 250 }])('gets the same entry segments when no neck below the full width is allowed: %o', (options) => {
    // Without necks no segment near the centre is legal at all, which must not stop the search for those farther out.
    const strict = accessOf(setup(loadBoard(dsn).board, options), 'a1');
    const segments = (found: readonly EntrySegment[]): Omit<EntrySegment, 'id'>[] => found.map(({ id: _id, ...segment }) => segment);
    expect([strict.kind, segments(strict.entries)]).toEqual([kind, segments(entries)]);
  });

  it('is routed with wires of the full width only, cleanly', async () => {
    const result = await autoroute(dsn);
    expect([result.status, verifySes(dsn, result.ses).routerIntroduced]).toEqual(['complete', []]);
    const routed = parseSes(result.ses, found.board).content?.routed;
    expect(routed?.wires.length).toBeGreaterThan(0);
    expect(new Set(routed?.wires.map(({ width }) => width))).toEqual(new Set([2500]));
  });
});

describe('a KiCad custom pad, whose DSN shape is the hull of its anchor and its other shapes', () => {
  const dsn = fixture('custom-pad');
  const found = setup(loadBoard(dsn).board);
  const pad = found.board.pads.find(({ ref }) => ref === 'U1');
  // The anchor is 700 by 1500 µm around the pin at (5000, -6000) µm. The hull reaches 2850 µm to the right of the pin,
  // towards the other pad, over what can be no copper.
  const inAnchor = ({ x, y }: Point): boolean => Math.abs(x - 50000) <= 3500 && Math.abs(y + 60000) <= 7500;

  it('is reached in its anchor only', () => {
    const nodes = [...found.access.onNet].filter(({ item }) => item.kind === 'pad' && item.index === pad?.id).map(({ column }) => pointOf(found.lattice, column));
    const entries = found.access.entries.filter((entry) => entry.pad === pad?.id);
    expect(nodes.length + entries.length).toBeGreaterThan(0);
    for (const at of [...nodes, ...entries.map(({ anchor }) => anchor)]) expect(inAnchor(at)).toBe(true);
  });

  it('is routed with every wire end in it lying in its anchor, cleanly', async () => {
    const result = await autoroute(dsn);
    expect([result.status, verifySes(dsn, result.ses).routerIntroduced]).toEqual(['complete', []]);
    const wires = parseSes(result.ses, found.board).content?.routed.wires ?? [];
    const ends = wires.flatMap(({ points }) => [points[0], points.at(-1)]).filter((end): end is Point => end !== undefined && pad !== undefined && isIn(copperOn(pad, 0), end));
    expect(ends.length).toBeGreaterThan(0);
    for (const end of ends) expect(inAnchor(end)).toBe(true);
  });
});

describe('a KiCad custom pad whose round anchor reaches past the polygon that the DSN has for it', () => {
  const dsn = fixture('round-anchor');
  const found = setup(loadBoard(dsn).board);
  const pad = found.board.pads.find(({ ref }) => ref === 'U1');
  // The anchor is a circle of 1600 µm around the pin at (5000, -6000) µm. The DSN has a polygon of 32 sides in it, whose
  // sides across the axes are 796.1 µm from the pin, so the node at (5796.9, -6000.3) µm is in the anchor only.
  const inHull = (at: Point): boolean => pad !== undefined && isIn(copperOn(pad, 0), at);

  it('is reached only where it has both', () => {
    const nodes = [...found.access.onNet].filter(({ item }) => item.kind === 'pad' && item.index === pad?.id).map(({ column }) => pointOf(found.lattice, column));
    expect(found.lattice.pitch).toBe(1017);
    expect(nodes).toContainEqual({ x: 56952, y: -60003 });
    expect(nodes).not.toContainEqual({ x: 57969, y: -60003 });
    for (const at of nodes) expect(inHull(at)).toBe(true);
  });

  it('is routed from the side where its anchor reaches past the polygon, with every wire end in both, cleanly', async () => {
    const result = await autoroute(dsn);
    expect([result.status, verifySes(dsn, result.ses).routerIntroduced]).toEqual(['complete', []]);
    const wires = parseSes(result.ses, found.board).content?.routed.wires ?? [];
    const ends = wires.flatMap(({ points }) => [points[0], points.at(-1)]).filter((end): end is Point => end !== undefined && Math.abs(end.x - 50000) <= 8000);
    expect(ends.length).toBeGreaterThan(0);
    for (const end of ends) expect(inHull(end)).toBe(true);
  });
});

describe('a KiCad custom pad whose anchor a pad of another net that its hull overlaps leaves no room to end a wire in', () => {
  const dsn = fixture('crowded-landing');
  const { board } = loadBoard(dsn);
  // The anchor is a circle of 50 µm around the pin at (10000, -6000) µm, 75 µm from the pad of B, which the hull overlaps.
  // The end of a wire needs 200 µm of clearance from that pad, and half a neck of 100 µm.
  const pad = padNamed(board, 'a1');
  const inHull = (at: Point): boolean => isIn(copperOn(pad, 0), at);

  it('has no access in its anchor', () => {
    expect(accessOf(setup(board), 'a1').kind).toBe('none');
  });

  it('is reached in its hull once the crowded anchor is left out, clear of the other pad', () => {
    const found = setup(withoutCrowdedLandings(board, resolveRules(board)));
    const { kind, nodes, entries } = accessOf(found, 'a1');
    expect(kind).not.toBe('none');
    const ends = [...nodes.map((column) => pointOf(found.lattice, column)), ...entries.map(({ anchor }) => anchor)];
    expect(ends.length).toBeGreaterThan(0);
    for (const at of ends) expect(inHull(at)).toBe(true);
  });

  it('is routed with every wire end in it lying in its hull, cleanly', async () => {
    const result = await autoroute(dsn);
    expect([result.status, verifySes(dsn, result.ses).routerIntroduced]).toEqual(['complete', []]);
    const wires = parseSes(result.ses, board).content?.routed.wires ?? [];
    const ends = wires.flatMap(({ points }) => [points[0], points.at(-1)]).filter((end): end is Point => end !== undefined && Math.abs(end.x - 100000) <= 15000);
    expect(ends.length).toBeGreaterThan(0);
    for (const end of ends) expect(inHull(end) || isIn(copperOn(padNamed(board, 'b1'), 0), end)).toBe(true);
  });
});

describe('a pad between others that leave no room for the full width', () => {
  const { kind, pad, entries, nodes } = accessOf(setup(loadBoard(fixture('necked-center')).board), 'a1');

  it('gets necked entry segments from its centre, and so no edge anchor', () => {
    expect([kind, nodes]).toEqual(['necked-center', []]);
    expect(entries.length).toBeGreaterThan(0);
    for (const { anchorKind, anchor, endsIn } of entries) expect([anchorKind, anchor, endsIn]).toEqual(['center', pad.center, 'node']);
  });

  it('takes the width that leaves the clearance and the guard on both sides, 300 µm from the centre', () => {
    expect(widestOf(entries)).toBe(2 * (3000 - 2000 - GUARD));
  });
});

describe('a pad with an on-net node away from its centre', () => {
  const found = setup(loadBoard(fixture('off-center-node')).board);
  const { kind, pad, entries, nodes } = accessOf(found, 'a1');

  it('needs no entry segment', () => {
    expect([kind, entries]).toEqual(['on-net-node', []]);
    expect(nodes.length).toBeGreaterThan(0);
  });

  it('has no such node near the centre, which pads 300 µm away block', () => {
    for (const column of nodes) expect(Math.abs(pointOf(found.lattice, column).x - pad.center.x)).toBeGreaterThan(2000);
  });
});

describe('a pad that only a wire of 99.6 µm can reach', () => {
  const { board } = loadBoard(fixture('too-narrow'));

  it('has no access, because the narrowest neck is 100 µm', () => {
    expect(accessOf(setup(board), 'a1')).toMatchObject({ kind: 'none', entries: [], nodes: [] });
  });

  it('has access when narrower necks are allowed', () => {
    const { kind, entries } = accessOf(setup(board, { minNeckWidth: 99.6 }), 'a1');
    expect([kind, widestOf(entries)]).toEqual(['necked-center', 996]);
    expect(accessOf(setup(board, { minNeckWidth: 99.7 }), 'a1').kind).toBe('none');
  });

  it('has no access at k = 8 either', () => {
    expect(accessOf(setup(board, {}, 8), 'a1').kind).toBe('none');
  });
});

describe('two pads in a channel 10 µm wider than a full-width wire needs', () => {
  const { board } = loadBoard(fixture('tight-channel'));
  const kindsAt = (k: Lattice['k']): (AccessKind | undefined)[] => ['a1', 'a2'].map((pin) => accessOf(setup(board, {}, k), pin).kind);

  it('have no legal node around them at k = 4, so that only the one near the mouth has an entry', () => {
    expect(kindsAt(4)).toEqual(['none', 'necked-center']);
  });

  it('have legal nodes on the axis of the channel at k = 8', () => {
    expect(kindsAt(8)).toEqual(['full-width-center', 'full-width-center']);
  });
});

describe('a pad with no legal node in reach but other pads of its net', () => {
  it('gets entry segments that end in those', () => {
    const found = setup(loadBoard(fixture('own-copper')).board);
    const { kind, pad, entries } = accessOf(found, 'a1');
    expect(kind).toBe('necked-center');
    expect(entries.length).toBeGreaterThan(0);
    const others = ['a2', 'a3'].map((pin) => copperOn(padNamed(found.board, pin), 0));
    for (const { endsIn, end } of entries) {
      expect(endsIn).toBe('own-copper');
      expect(others.some((copper) => isIn(copper, end))).toBe(true);
    }
    for (const copper of others) expect(entries.some(({ end }) => isIn(copper, end))).toBe(true);
    // The node at the centre itself is in a3, but a segment to it would have no length.
    expect(entries.map(({ end }) => end)).not.toContainEqual(pad.center);
    const { pitch } = found.lattice;
    expect([pad.center.x / pitch, pad.center.y / pitch].every(Number.isInteger)).toBe(true);
  });
});

it('does not take a minimum neck width above the class width for a reason to reject the class width', () => {
  // Without any node inside: the pads are smaller than the pitch and off the lattice.
  const { board } = loadBoard(`(pcb dots (resolution um 10) (unit um)
    (structure (layer F (type signal)) (boundary (path pcb 0 0 0 5000 0 5000 5000 0 5000 0 0)) (via V) (rule (width 200) (clearance 200)))
    (placement (component I (place J1 0 0 front 0)))
    (library (image I (pin P 1 1067.85 1067.85) (pin P 2 3101.85 3101.85)) (padstack P (shape (circle F 50))) (padstack V (shape (circle F 600))))
    (network (net A (pins J1-1 J1-2))) (wiring))`);
  const { access } = setup(board, { minNeckWidth: 300 });
  expect([...access.onNet]).toEqual([]);
  expect(access.terminals.map(({ kind }) => kind)).toEqual(['full-width-center', 'full-width-center']);
  expect(new Set(access.entries.map(({ width }) => width))).toEqual(new Set([2000]));
});

it('finds access on each layer, and gives the pad the better kind of the two', () => {
  // On the front, pads 1 and 3 are 10 µm too close for a full-width wire at their centres. Pad 1 is also on the back.
  const { board } = loadBoard(`(pcb through (resolution um 10) (unit um)
    (structure (layer F (type signal)) (layer B (type signal)) (boundary (path pcb 0 0 0 9000 0 9000 5000 0 5000 0 0)) (via V) (rule (width 200) (clearance 200)))
    (placement (component I (place J1 0 0 front 0)))
    (library (image I (pin P 1 2000 2500) (pin P 2 7000 2500) (pin Q 3 2490 2500) (pin Q 4 2500 4000))
      (padstack P (shape (circle F 400)) (shape (circle B 400))) (padstack Q (shape (circle F 400))) (padstack V (shape (circle F 600)) (shape (circle B 600))))
    (network (net A (pins J1-1 J1-2)) (net M (pins J1-3 J1-4))) (wiring))`);
  const found = setup(board);
  const slots = [...found.access.onNet].filter(({ item }) => item.index === padNamed(board, '2').id).map(({ layerSlot }) => layerSlot);
  expect(new Set(slots)).toEqual(new Set([0, 1]));
  expect(accessOf(found, '1').kind).toBe('full-width-center');
  expect(accessOf(found, '3').kind).not.toBe('full-width-center');
});

describe('from DSN to SES', () => {
  it.each(['blocked-center', 'necked-center', 'off-center-node'])('connects the pad of %s without a violation', (name) => {
    const dsn = fixture(name);
    const found = setup(loadBoard(dsn).board);
    const { board } = found;
    const net = padNamed(board, 'a1').net ?? -1;
    const entry = accessOf(found, 'a1').entries.reduce<EntrySegment | undefined>((best, next) => (best === undefined || next.width > best.width ? next : best), undefined);
    const from = entry?.column ?? accessOf(found, 'a1').nodes[0] ?? -1;
    const [to = -1] = accessOf(found, 'a2').nodes;
    const path = pathsTo(found, net, 0, to)(from);
    const routed: Wiring = { wires: [...(entry === undefined ? [] : [entryWire(entry)]), ...path], vias: [] };
    const before = verifyBoard(board, EMPTY_WIRING);
    const report = verifySes(dsn, writeSes(board, routed));
    expect([before.unrouted - report.unrouted, report.routerIntroduced]).toEqual([1, []]);
  });
});

const entryWire = ({ net, layer, width, anchor, end }: EntrySegment): Wire => ({ net, layer, width, points: [anchor, end], origin: 'router' });

/** Breadth-first search over the legal nodes of one layer. The result gives the wire from a column to `root`: none if it is the root or cannot reach it. */
function pathsTo({ rules, profiles, lattice, maps }: Setup, net: NetId, slot: number, root: number): (from: number) => Wire[] {
  const { nx, ny, layers } = lattice;
  const next = new Map([[root, root]]);
  for (const column of next.keys()) {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
      const [ix, iy] = [(column % nx) + dx, Math.floor(column / nx) + dy];
      const neighbour = iy * nx + ix;
      if (ix < 0 || ix >= nx || iy < 0 || iy >= ny || next.has(neighbour) || !wireLegal(maps, net, profiles.wireOf(net), slot, neighbour)) continue;
      next.set(neighbour, column);
    }
  }
  return (from) => {
    if (from === root || !next.has(from)) return [];
    const points = [pointOf(lattice, from)];
    for (let column = from; column !== root; ) {
      column = next.get(column) ?? root;
      points.push(pointOf(lattice, column));
    }
    return [{ net, layer: layers[slot] ?? -1, width: rules.wireWidth(net), points, origin: 'router' }];
  };
}

/** Returns a function that gives integers from 0 to below `bound`, from a fixed Lehmer sequence. */
function generator(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (state * 48271) % 2147483647;
    return state % bound;
  };
}

/**
 * A board of 7 by 7 mm with two rows of fine-pitch pads at any angle, and pads of other shapes anywhere: some
 * on both layers, some beside their pin position, and some without a net. It has openings and input wiring too.
 */
function randomBoard(random: (bound: number) => number): Board {
  const at = (): string => `${600 + random(58_000) / 10} ${600 + random(58_000) / 10}`;
  const rows = [0, 1].map((id) => ({ id, pitch: 260 + random(200), count: 6 }));
  const pins = (count: number): number[] => Array.from({ length: count }, (_, pin) => pin);
  const shapes = ['Round', 'Oval', 'Arrow', 'Beside', 'Through', 'Dot'];
  const singles = pins(9);
  const members: Record<string, string[]> = { A: [], B: [], Wide: [], none: [] };
  const nets = ['A', 'B', 'Wide', 'none'];
  for (const ref of [...rows.flatMap(({ id, count }) => pins(count).map((pin) => `R${id}-${pin}`)), ...singles.map((id) => `S${id}-1`)]) {
    members[nets[random(nets.length)] ?? 'none']?.push(ref);
  }
  const net = (name: string): string => `(net ${name} (pins ${members[name]?.join(' ')}))`;
  const { board } = loadBoard(`(pcb random (resolution um 10) (unit um)
    (structure (layer F (type signal)) (layer B (type signal))
      (boundary (path pcb 0 0 0 7000 0 7000 6000 6000 7000 0 7000 0 0))
      (keepout "" (polygon signal 0 3000 3000 3400 3000 3400 3300 3000 3000)) (keepout "" (polygon F 0 1000 5000 1800 5000 1800 5200 1000 5000))
      (via_keepout "" (polygon F 0 2000 4000 2800 4000 2800 4800 2000 4800 2000 4000))
      (via V) (rule (width 200) (clearance 150) (clearance 50 (type smd_smd))))
    (placement
      ${rows.map(({ id }) => `(component Row${id} (place R${id} ${at()} front ${random(24) * 15}))`).join(' ')}
      ${singles.map((id) => `(component I${id} (place S${id} ${at()} front ${random(24) * 15}))`).join(' ')})
    (library
      ${rows.map(({ id, pitch, count }) => `(image Row${id} ${pins(count).map((pin) => `(pin Finger ${pin} ${pin * pitch} 0)`).join(' ')})`).join('\n')}
      ${singles.map((id) => `(image I${id} (pin ${shapes[random(shapes.length)]} 1 0 0) ${id === 0 ? '(keepout "" (circle F 500 900 0))' : ''})`).join('\n')}
      (padstack Finger (shape (rect F -60 -500 60 500))) (padstack Round (shape (circle F 700))) (padstack Oval (shape (path F 300 -500 0 500 100)))
      (padstack Arrow (shape (polygon F 0 -500 -400 500 0 -500 400 -200 0 -500 -400))) (padstack Beside (shape (circle F 300 250 0)))
      (padstack Through (shape (circle F 500)) (shape (circle B 500))) (padstack Dot (shape (circle F 60)))
      (padstack V (shape (circle F 600)) (shape (circle B 600))))
    (network ${net('A')} ${net('B')} ${net('Wide')}
      (class One A B (circuit (use_via V)) (rule (width 200) (clearance 150)))
      (class Two Wide (circuit (use_via V)) (rule (width 350) (clearance 200))))
    (wiring (wire (path F 250 ${at()} ${at()})(net A)) (wire (path B 250 ${at()} ${at()})(net B)) (via V ${at()} (net A)) (wire (path F 250 ${at()} ${at()}))))`);
  // As the router sees it, because the verifier holds new wires to that.
  return withoutAdoption(board);
}

describe('a pad that has joined a net only by overlapping its copper', () => {
  it('has no access, and none of the nodes in its keep-away is legal for the net', () => {
    const adopted = loadBoard(readFixture('model/normalise/netless-pad-adopted.dsn').replace('(pins J1-pad)', '(pins J1-pad J1-right)').replace('(net R (pins J1-right))', '')).board;
    const found = setup(withoutAdoption(adopted));
    for (const pin of ['onPad', 'onAdopted']) {
      const { pad, ...access } = accessOf(found, pin);
      expect(access).toEqual({ kind: undefined, entries: [], nodes: [] });
      expect([...found.access.onNet].filter(({ layerSlot, column }) => layerSlot === 0 && isIn(copperOn(pad, 0), pointOf(found.lattice, column)))).toEqual([]);
    }
    expect(accessOf(found, 'pad').kind).not.toBe('none');
  });
});

describe('a long neck', () => {
  const board = loadBoard(readFixture('router/route/long-neck.dsn')).board;
  const { rules, profiles, lattice, maps, access } = setup(board, {}, 16);
  const { id, center } = padNamed(board, 'a1');
  const long = buildAccess(board, rules, profiles, maps, new Set([id]));
  const added = long.entries.slice(access.entries.length);

  it('is there only for the pads that are asked for, after all other segments', () => {
    expect(access.entries.filter(({ anchorKind }) => anchorKind === 'inner')).toEqual([]);
    expect(long.entries.slice(0, access.entries.length)).toEqual(access.entries);
    expect([long.terminals, added.length > 0, new Set(added.map(({ pad, anchorKind }) => `${pad} ${anchorKind}`))]).toEqual([access.terminals, true, new Set([`${id} inner`])]);
    expect(long.entries.map((entry) => entry.id)).toEqual(long.entries.map((_, index) => index));
  });

  it('starts in the pad, ends at a legal node past the pads around it, and breaks no rule', () => {
    const copper = copperOn(padNamed(board, 'a1'), 0);
    expect(added.every(({ anchor, net, column, end }) => isIn(copper, anchor) && wireLegal(maps, net, profiles.wireOf(net), 0, column) && sqDist(end, pointOf(lattice, column)) === 0)).toBe(true);
    expect(added.some(({ end }) => end.y < center.y - 36_000)).toBe(true);
    const wires = added.map(entryWire);
    expect(wires.every(({ width }) => width >= 1000 && width <= 10_000)).toBe(true);
    expect(verifyBoard(board, { wires, vias: [] }).routerIntroduced.filter(({ kind }) => kind !== 'dangling')).toEqual([]);
  });
});

describe('random boards', () => {
  const options = { edgeClearance: 250, holeClearance: 300 };
  const boards = (seed: number, count: number): Setup[] => {
    const random = generator(seed);
    return Array.from({ length: count }, () => setup(randomBoard(random), options));
  };

  it('have every legal node inside a pad as an on-net node, and entry segments only without one', () => {
    let count = 0;
    for (const { board, profiles, lattice, maps, access } of boards(20261217, 12)) {
      const inPads = [...access.onNet].filter(({ item }) => item.kind === 'pad');
      const keys = new Set(inPads.map(({ net, layerSlot, column, item }) => `${net} ${layerSlot} ${column} ${item.kind} ${item.index}`));
      const expected = new Set<string>();
      const active = board.pads.filter(({ net }) => net !== null && profiles.wireOf(net) >= 0);
      for (const pad of active) {
        const net = pad.net ?? -1;
        lattice.layers.forEach((layer, slot) => {
          const copper = copperOn(pad, layer);
          for (let column = 0; copper.length > 0 && column < lattice.nx * lattice.ny; column++) {
            if (wireLegal(maps, net, profiles.wireOf(net), slot, column) && isIn(copper, pointOf(lattice, column))) expected.add(`${net} ${slot} ${column} pad ${pad.id}`);
          }
        });
      }
      expect(keys).toEqual(expected);
      expect(inPads).toHaveLength(keys.size);
      expect(access.terminals.map(({ pad }) => pad)).toEqual(active.map(({ id }) => id));
      const onLayer = new Set(inPads.map(({ item, layerSlot }) => `${item.index} ${lattice.layers[layerSlot]}`));
      expect(access.entries.filter(({ pad, layer }) => onLayer.has(`${pad} ${layer}`))).toEqual([]);
      count += keys.size;
    }
    expect(count).toBeGreaterThan(500);
  });

  it('have entry segments of the widest legal width, from the right anchor to the right end', () => {
    const seen = { center: 0, edge: 0, inner: 0, node: 0, 'own-copper': 0, necked: 0, narrow: 0 };
    for (const { board, rules, profiles, lattice, maps, access } of boards(4711, 40)) {
      const foreignOf = (net: NetId, layer: number): { shape: Shape; keepAway: number }[] => [
        ...copperItems(board, EMPTY_WIRING)
          .filter(({ rule }) => rule.net !== net)
          .flatMap(({ rule, copper }) => copper.filter((piece) => piece.layer === layer).map(({ shape }) => ({ shape, keepAway: rules.required({ kind: 'wire', net }, rule) + GUARD }))),
        ...(board.outline?.enforced ? [{ shape: board.outline.shape, keepAway: 2500 + GUARD }] : []),
        ...board.cutouts.filter(({ exemptNet }) => exemptNet !== net).map(({ shape }) => ({ shape, keepAway: 2500 + GUARD })),
        ...board.holes.filter(({ exemptNet }) => exemptNet !== net).map(({ shape }) => ({ shape, keepAway: 3000 + GUARD })),
        ...board.ruleAreas.filter((area) => area.enforced && area.layer === layer && area.blocks !== 'vias').map(({ shape }) => ({ shape, keepAway: GUARD })),
      ];
      /** The pads and the input wiring of the net, but for one pad. */
      const otherCopper = (net: NetId, pad: number, layer: number): Shape[] =>
        copperItems(board, EMPTY_WIRING)
          .filter(({ ref }) => ref.net === net && !(ref.kind === 'pad' && ref.index === pad))
          .flatMap(({ copper }) => copper.filter((piece) => piece.layer === layer).map(({ shape }) => shape));
      const isClear = (net: NetId, layer: number, wire: Shape): boolean => foreignOf(net, layer).every(({ shape, keepAway }) => gap(wire, shape) >= keepAway - EPS);
      const anchorKinds = new Map<string, string>();
      access.entries.forEach((entry, index) => {
        const { id, pad, net, layer, anchor, anchorKind, column, end, width, endsIn } = entry;
        const owner = board.pads[pad];
        if (owner === undefined) throw new Error(`there is no pad ${pad}`);
        expect([id, owner.net, end]).toEqual([index, net, pointOf(lattice, column)]);
        expect(Number.isInteger(anchor.x) && Number.isInteger(anchor.y) && isIn(copperOn(owner, layer), anchor)).toBe(true);
        if (anchorKind === 'center') expect(anchor).toEqual(owner.center);
        else expectEdgeAnchor(owner, entry);
        expect(anchorKinds.get(`${pad} ${layer}`) ?? anchorKind).toBe(anchorKind);
        anchorKinds.set(`${pad} ${layer}`, anchorKind);

        const isLegal = wireLegal(maps, net, profiles.wireOf(net), lattice.layers.indexOf(layer), column);
        expect(endsIn).toBe(isLegal ? 'node' : 'own-copper');
        if (!isLegal) expect(isIn(otherCopper(net, pad, layer), end)).toBe(true);

        const fits = (w: number): boolean => isClear(net, layer, capsule(anchor, end, w / 2));
        expect(width).toBeGreaterThanOrEqual(rules.minNeckWidth(net));
        expect(width).toBeLessThanOrEqual(rules.wireWidth(net));
        const [before] = access.entries.slice(Math.max(0, index - 1), index);
        if (before !== undefined && before.pad === pad && before.layer === layer && before.column === column) {
          // The second one to a node is as wide as the pad, if the first one is wider.
          const circleAtCenter = (diameter: number): boolean => copperOn(owner, layer).some((shape) => holds(shape, owner.center, diameter / 2));
          expect([anchorKind, width < before.width, fits(width)]).toEqual(['center', true, true]);
          expect(width === rules.minNeckWidth(net) || (circleAtCenter(width) && !circleAtCenter(width + 1))).toBe(true);
          seen.narrow += 1;
          return;
        }
        expect([fits(width), width === rules.wireWidth(net) || !fits(width + 1)]).toEqual([true, true]);
        seen[anchorKind] += 1;
        seen[endsIn] += 1;
        if (width < rules.wireWidth(net)) seen.necked += 1;
      });

      // Every node in reach of the centre that allows a wide enough wire has its entry segment, but if one where a wire
      // may go on allows a wire of the full width, only those that do.
      for (const { pad: id } of access.terminals) {
        const pad = board.pads[id];
        const net = pad?.net ?? -1;
        lattice.layers.forEach((layer, slot) => {
          const copper = pad === undefined ? [] : copperOn(pad, layer);
          if (pad === undefined || !isIn(copper, pad.center) || [...access.onNet].some(({ item, layerSlot }) => item.kind === 'pad' && item.index === id && layerSlot === slot)) return;
          const clearance = rules.required({ kind: 'wire', net }, { kind: 'wire', net });
          const reach = circumradius(copper, pad.center) + rules.wireWidth(net) / 2 + clearance + GUARD + 3 * lattice.pitch;
          const others = otherCopper(net, id, layer);
          const fitting = (width: number): number[] =>
            Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column).filter((column) => {
              const end = pointOf(lattice, column);
              const distance = Math.sqrt(sqDist(pad.center, end));
              if (distance > reach || distance === 0) return false;
              if (!wireLegal(maps, net, profiles.wireOf(net), slot, column) && !isIn(others, end)) return false;
              return isClear(net, layer, capsule(pad.center, end, width / 2));
            });
          const full = fitting(rules.wireWidth(net));
          const expected = full.some((column) => wireLegal(maps, net, profiles.wireOf(net), slot, column)) ? full : fitting(rules.minNeckWidth(net));
          const actual = access.entries.filter((entry) => entry.pad === id && entry.layer === layer && entry.anchorKind === 'center').map(({ column }) => column);
          expect([...new Set(actual)]).toEqual(expected);
        });
      }
    }
    const { inner, ...others } = seen;
    expect([inner, Math.min(...Object.values(others)) > 20]).toEqual([0, true]);
  }, 60_000);

  it('have no violation along any path over legal nodes with the entry segments at its ends', () => {
    let [paths, necked] = [0, 0];
    for (const found of boards(99, 20)) {
      const { board, rules, lattice, access } = found;
      // One net at a time, because nothing keeps the wires of two nets apart here.
      for (const { id: net } of board.nets) {
        const connected: Wire[] = [];
        const entries = access.entries.filter((entry) => entry.net === net);
        lattice.layers.forEach((layer, slot) => {
          const onLayer = entries.filter((entry) => entry.layer === layer);
          connected.push(...onLayer.filter(({ endsIn }) => endsIn === 'own-copper').map(entryWire));
          const toNodes = onLayer.filter(({ endsIn }) => endsIn === 'node');
          const nodes = [...access.onNet].filter((node) => node.net === net && node.layerSlot === slot).map(({ column }) => column);
          const left = new Set([...toNodes.map(({ column }) => column), ...nodes]);
          // One root for each connected part of the legal nodes. The other places to end in get a path to it.
          while (left.size > 0) {
            const [root = -1] = left;
            const pathFrom = pathsTo(found, net, slot, root);
            const reached = [...left].filter((column) => column === root || pathFrom(column).length > 0);
            for (const column of reached) left.delete(column);
            const chosen = reached.slice(0, 30);
            const segments = toNodes.filter(({ column }) => chosen.includes(column)).map(entryWire);
            // A single entry segment with nothing to connect to would dangle.
            if (chosen.length === 1 && segments.length < 2) continue;
            const wires = chosen.flatMap(pathFrom);
            connected.push(...segments, ...wires);
            paths += wires.length;
          }
        });
        expect(verifyBoard(board, { wires: connected, vias: [] }, options).routerIntroduced).toEqual([]);
        necked += connected.filter(({ width }) => width < rules.wireWidth(net)).length;

        // Nothing but the loose end may be wrong with the entry segments that connect to nothing here.
        const all = verifyBoard(board, { wires: entries.map(entryWire), vias: [] }, options).routerIntroduced;
        expect(all.filter(({ kind }) => kind !== 'dangling')).toEqual([]);
      }
    }
    expect(Math.min(paths, necked)).toBeGreaterThan(50);
  }, 60_000);
});
