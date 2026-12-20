import { describe, expect, it } from 'vitest';
import { gap } from '../../src/geom/distance.js';
import { capsule } from '../../src/geom/shapes.js';
import { type Board, EMPTY_WIRING, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { type AdvancedRuleOptions, type RuleOptions, resolveRules } from '../../src/model/rules.js';
import { buildAccess } from '../../src/router/access.js';
import { buildLattice, columnOf } from '../../src/router/lattice.js';
import { DEFAULT_SEED } from '../../src/router/net-order.js';
import { createOccupancy } from '../../src/router/occupancy.js';
import { type Profiles, buildProfiles } from '../../src/router/profiles.js';
import { createRouteSession } from '../../src/router/route.js';
import { buildStaticMaps, wireLegal } from '../../src/router/static-maps.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoardWithConstraints } from '../../src/verify/verify.js';
import { netNamed } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

/**
 * Boards of 40 × 30 mm, all lengths in µm, every class 200 wide with a clearance of 200, and pads of 1000:
 * - `mains-to-logic`: MAINS from (5000, -15000) to (35000, -15000). Its straight line passes 900 from the LOGIC pad at
 *   (20000, -16500), whose net goes down to (20000, -26000), and 4000 from the line of SENSE at y = -11000.
 * - `slot`: HV from (19000, -10000) to (19000, -20000), and LV at x = 21500 with an input wire between its pads, behind
 *   a 500 wide slot from y = -3000 to -27000. The pads of HV and LV are 1500 apart through the air and some 14000 over
 *   the surface, around an end of the slot.
 * - `inner-layer`: four layers, HV between SMD pads on F at (5000, -15000) and (35000, -15000), and across its way a
 *   wall of 12 through pads at x = 20000, each the only pad of its net, 1500 apart and up to 750 from the outline.
 */
const fixture = (name: string, edit: (dsn: string) => string = (dsn) => dsn): Board => {
  const { board, diagnostics } = loadBoard(edit(readFixture(`router/creepage/${name}.dsn`)));
  if (diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));
  return board;
};

const WALL = Array.from({ length: 12 }, (_, index) => `W${index + 1}`);

const RULES: Readonly<Record<'mains-to-logic' | 'slot' | 'inner-layer', AdvancedRuleOptions>> = {
  'mains-to-logic': { creepageRules: [{ netsA: ['MAINS'], netsB: ['LOGIC', 'SENSE'], clearanceUm: 2500 }] },
  slot: { creepageRules: [{ netsA: ['HV'], netsB: ['LV'], clearanceUm: 3000 }] },
  'inner-layer': { creepageRules: [{ netsA: ['HV'], netsB: WALL, clearanceUm: 2500 }] },
};

const limits = { seed: DEFAULT_SEED, maxPasses: 100, effortLimit: Infinity, timeLimitMs: null, maxLatticeNodes: Infinity };

async function route(board: Board, advanced: AdvancedRuleOptions): Promise<Wiring> {
  const session = createRouteSession(board, resolveRules(board, {}, advanced), netConnectivity(board, EMPTY_WIRING), limits);
  await session.run({});
  return session.wiring();
}

/** Nets on both sides of one rule, which keep the creepage distance from each other. */
const BOTH_SIDES = (nets: readonly string[]): AdvancedRuleOptions => ({ creepageRules: [{ netsA: nets, netsB: nets, clearanceUm: 2500 }] });

type WireLegal = (net: string, at: readonly [number, number], layerSlot?: number) => boolean;

/** Whether a wire of the net may pass the node nearest to a point in µm, on a layer slot, by static maps built once for the rules. */
function wireLegality(board: Board, advanced: AdvancedRuleOptions, options: RuleOptions = {}): WireLegal {
  const rules = resolveRules(board, options, advanced);
  const profiles = buildProfiles(board, rules);
  const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes: Infinity });
  const maps = buildStaticMaps(board, rules, profiles, lattice);
  return (net, [x, y], layerSlot = 0) => {
    const id = netNamed(board, net);
    return wireLegal(maps, id, profiles.wireOf(id), layerSlot, columnOf(lattice, Math.round((10 * x) / lattice.pitch), Math.round((10 * y) / lattice.pitch)));
  };
}

/** The smallest gap in µm, on each layer, between the router wires of one net and the copper of the others. */
function closestOnLayers(board: Board, wiring: Wiring, net: string, others: readonly string[]): Map<number, number> {
  const id = netNamed(board, net);
  const otherIds = new Set(others.map((name) => netNamed(board, name)));
  const theirs = [
    ...board.pads.filter((pad) => pad.net !== null && otherIds.has(pad.net)).flatMap(({ copper }) => copper),
    ...[...board.wiring.wires, ...wiring.wires]
      .filter((wire) => wire.net !== null && otherIds.has(wire.net))
      .flatMap(({ layer, width, points }) => points.slice(1).map((b, index) => ({ layer, shape: capsule(points[index] ?? b, b, width / 2) }))),
  ];
  const closest = new Map<number, number>();
  for (const { layer, width, points } of wiring.wires.filter((wire) => wire.net === id)) {
    for (const [index, b] of points.slice(1).entries()) {
      const shape = capsule(points[index] ?? b, b, width / 2);
      for (const other of theirs.filter((piece) => piece.layer === layer)) {
        closest.set(layer, Math.min(closest.get(layer) ?? Infinity, gap(shape, other.shape) / 10));
      }
    }
  }
  return closest;
}

describe('profiles under creepage rules', () => {
  it('splits a class by the sides that its nets take in the rules, and keeps nets on the same sides together', () => {
    const board = fixture('mains-to-logic');
    const ids = ['MAINS', 'LOGIC', 'SENSE'].map((name) => netNamed(board, name));
    const plain = buildProfiles(board, resolveRules(board));
    expect(plain.wire).toHaveLength(1);
    expect(plain.via).toHaveLength(1);
    const split = buildProfiles(board, resolveRules(board, {}, RULES['mains-to-logic']));
    expect(split.wire).toEqual([
      { id: 0, width: 2000, clearance: 2000 },
      { id: 1, width: 2000, clearance: 2000 },
    ]);
    expect(ids.map(split.wireOf)).toEqual([0, 1, 1]);
    expect(ids.map(split.viaOf)).toEqual([0, 1, 1]);
    expect(split.via.map(({ via }) => via)).toEqual([0, 0]);
  });

  it('gives each net on both sides of a rule a profile of its own', () => {
    const board = fixture('mains-to-logic');
    const ids = ['MAINS', 'LOGIC', 'SENSE'].map((name) => netNamed(board, name));
    const profiles = buildProfiles(board, resolveRules(board, {}, BOTH_SIDES(['MAINS', 'LOGIC', 'SENSE'])));
    expect(ids.map(profiles.wireOf)).toEqual([0, 1, 2]);
    expect(ids.map(profiles.viaOf)).toEqual([0, 1, 2]);
  });

  it('is the same with an empty list of rules as without one, down to every node of every map', () => {
    for (const name of ['mains-to-logic', 'slot', 'inner-layer'] as const) {
      const board = fixture(name);
      const [without, empty] = [resolveRules(board), resolveRules(board, {}, { creepageRules: [] })];
      const [profiles, emptyProfiles] = [buildProfiles(board, without), buildProfiles(board, empty)];
      const ofNets = ({ wire, via, finest, wireOf, viasOf }: Profiles) => ({ wire, via, finest, nets: board.nets.map(({ id }) => [wireOf(id), viasOf(id)]) });
      expect(ofNets(emptyProfiles)).toEqual(ofNets(profiles));
      const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes: Infinity });
      const [maps, emptyMaps] = [buildStaticMaps(board, without, profiles, lattice), buildStaticMaps(board, empty, emptyProfiles, lattice)];
      const columns = Array.from({ length: lattice.nx * lattice.ny }, (_, column) => column);
      for (const { id } of profiles.wire) {
        for (const slot of lattice.layers.keys()) {
          expect(columns.map((column) => emptyMaps.wireOwner(id, slot, column))).toEqual(columns.map((column) => maps.wireOwner(id, slot, column)));
        }
      }
      for (const { id } of profiles.via) {
        expect(columns.map((column) => emptyMaps.viaOwner(id, column))).toEqual(columns.map((column) => maps.viaOwner(id, column)));
      }
      const [access, emptyAccess] = [buildAccess(board, without, profiles, maps), buildAccess(board, empty, emptyProfiles, emptyMaps)];
      expect(emptyAccess.entries).toEqual(access.entries);
      expect(emptyAccess.terminals).toEqual(access.terminals);
    }
  });
});

describe('static maps under creepage rules', () => {
  it('keep a wire the creepage distance away from fixed copper of the other side, as a straight distance', () => {
    const board = fixture('mains-to-logic');
    const [free, kept] = [wireLegality(board, {}), wireLegality(board, RULES['mains-to-logic'])];
    // 1500 above the centre of the LOGIC pad: 900 from its copper, which is enough clearance but not enough creepage.
    expect(free('MAINS', [20000, -15000])).toBe(true);
    expect(kept('MAINS', [20000, -15000])).toBe(false);
    // SENSE is on the same side of the rule as LOGIC, so it keeps only the clearance.
    expect(kept('SENSE', [20000, -15000])).toBe(true);
    // 3200 above: 2600 from the copper of the pad, more than 2500 + the guard band.
    expect(kept('MAINS', [20000, -13300])).toBe(true);
  });

  it('keep the creepage distance between nets on both sides of a rule, both ways', () => {
    const board = fixture('mains-to-logic');
    const kept = wireLegality(board, BOTH_SIDES(['MAINS', 'LOGIC']));
    // 1500 below the centre of the MAINS pad at (5000, -15000), and 1500 above that of the LOGIC pad.
    expect(kept('LOGIC', [5000, -16500])).toBe(false);
    expect(kept('MAINS', [20000, -15000])).toBe(false);
    // SENSE is on neither side.
    expect(kept('SENSE', [5000, -16500])).toBe(true);
  });

  it('let a wire nearer than the creepage distance through the air where the path over the surface around a slot is long enough', () => {
    const board = fixture('slot');
    const [free, kept, withoutSlot] = [wireLegality(board, {}), wireLegality(board, RULES.slot), wireLegality({ ...board, cutouts: [] }, RULES.slot)];
    // The centre of HV1, 2500 from the centre of LV1 across the slot.
    expect(kept('HV', [19000, -10000])).toBe(true);
    expect(withoutSlot('HV', [19000, -10000])).toBe(false);
    // On the same side of the slot as LV, 1400 from its pad and wire in a straight line that does not cross the slot.
    expect(free('HV', [23500, -8000])).toBe(true);
    expect(kept('HV', [23500, -8000])).toBe(false);
    // Past the end of the slot the path is straight again: 2900 from LV1 is legal only without the rule.
    expect(free('HV', [21500, -6600])).toBe(true);
    expect(kept('HV', [21500, -6600])).toBe(false);
  });

  it('keep the clearance through the air also where the slot relaxes the creepage distance', () => {
    // A wire from the centre of HV1 is 1900 from LV1 through the air: enough for a clearance of 200, not for one of 2000.
    const wider = fixture('slot', (dsn) => dsn.replace('(class Default HV LV (circuit (use_via V)) (rule (width 200) (clearance 200)))', '(class Default HV LV (circuit (use_via V)) (rule (width 200) (clearance 2000)))'));
    const center = [19000, -10000] as const;
    expect(wireLegality(fixture('slot'), RULES.slot, { edgeClearance: 50 })('HV', center)).toBe(true);
    expect(wireLegality(wider, RULES.slot, { edgeClearance: 50 })('HV', center)).toBe(false);
  });

  it('keep the creepage distance on outer layers only, by default', () => {
    const board = fixture('inner-layer');
    // Between two pads of the wall, 750 from each: enough clearance on every layer, not enough creepage on F and B.
    const between = [20000, -15000] as const;
    const onLayers = (advanced: AdvancedRuleOptions): boolean[] => {
      const legal = wireLegality(board, advanced);
      return [0, 1, 2, 3].map((slot) => legal('HV', between, slot));
    };
    expect(onLayers({})).toEqual([true, true, true, true]);
    expect(onLayers(RULES['inner-layer'])).toEqual([false, true, true, false]);
    expect(onLayers({ creepageRules: [{ netsA: ['HV'], netsB: WALL, clearanceUm: 2500, outerLayersOnly: false }] })).toEqual([false, false, false, false]);
  });
});

describe('occupancy under creepage rules', () => {
  /**
   * How many nets keep a wire and a via of the probed net, MAINS unless named, from the node 2000 below a wire of the
   * stamped net, SENSE unless named, on F along y = -11000, on F and B. That is enough clearance, but not enough
   * creepage on F.
   */
  function countsBelow(advanced: AdvancedRuleOptions, stamped = 'SENSE', probed = 'MAINS'): { wire: number[]; via: number } {
    const board = fixture('mains-to-logic');
    const rules = resolveRules(board, {}, advanced);
    const profiles = buildProfiles(board, rules);
    const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes: Infinity });
    const maps = buildStaticMaps(board, rules, profiles, lattice);
    const occupancy = createOccupancy(board, rules, profiles, maps, buildAccess(board, rules, profiles, maps));
    const node = (x: number, y: number): number => columnOf(lattice, Math.round((10 * x) / lattice.pitch), Math.round((10 * y) / lattice.pitch));
    const stampedNet = netNamed(board, stamped);
    const [from, to] = [node(10000, -11000), node(30000, -11000)];
    const steps = Array.from({ length: to - from + 1 }, (_, index) => ({ layerSlot: 0, column: from + index }));
    occupancy.stamp({ net: stampedNet, connections: [{ net: stampedNet, steps, startEntry: null, endEntry: null, planeDrop: false }] });
    const probedNet = netNamed(board, probed);
    const below = node(20000, -13000);
    return {
      wire: lattice.layers.map((_, slot) => occupancy.wire(profiles.wireOf(probedNet), slot, below)),
      via: occupancy.via(profiles.viaOf(probedNet), below),
    };
  }

  it('counts routed copper of the other side within the creepage distance, on the layers that it is on', () => {
    expect(countsBelow({})).toEqual({ wire: [0, 0], via: 0 });
    expect(countsBelow(RULES['mains-to-logic'])).toEqual({ wire: [1, 0], via: 1 });
    // A rule between MAINS and LOGIC only leaves SENSE out.
    expect(countsBelow({ creepageRules: [{ netsA: ['MAINS'], netsB: ['LOGIC'], clearanceUm: 2500 }] })).toEqual({ wire: [0, 0], via: 0 });
  });

  it('counts routed copper of a net on both sides of a rule for the others on its sides', () => {
    expect(countsBelow(BOTH_SIDES(['MAINS', 'LOGIC']), 'MAINS', 'LOGIC')).toEqual({ wire: [1, 0], via: 1 });
    expect(countsBelow(BOTH_SIDES(['MAINS', 'LOGIC']), 'LOGIC', 'MAINS')).toEqual({ wire: [1, 0], via: 1 });
    expect(countsBelow(BOTH_SIDES(['MAINS', 'LOGIC']), 'MAINS', 'SENSE')).toEqual({ wire: [0, 0], via: 0 });
  });
});

describe('routing under creepage rules, verified with the creepage rules', () => {
  it.each(['mains-to-logic', 'slot', 'inner-layer'] as const)('routes %s completely, without a creepage or a clearance violation', async (name) => {
    const board = fixture(name);
    const advanced = RULES[name];
    const wiring = await route(board, advanced);
    const report = verifyBoardWithConstraints(board, wiring, {}, advanced);
    expect(report.unrouted).toBe(0);
    expect(report.routerIntroduced).toEqual([]);
    expect(report.constraints).toEqual([]);
  });

  it('keeps the creepage distance between nets on both sides of a rule', async () => {
    // SENSE moves to where the straight line between its pads passes 1500 above the centre of the MAINS pad at (5000, -15000).
    const board = fixture('mains-to-logic', (dsn) =>
      dsn.replace('(pin Through s1 10000 -11000)', '(pin Through s1 1500 -13500)').replace('(pin Through s2 30000 -11000)', '(pin Through s2 9000 -13500)'),
    );
    const advanced = BOTH_SIDES(['MAINS', 'SENSE']);
    const report = verifyBoardWithConstraints(board, await route(board, advanced), {}, advanced);
    expect(report.unrouted).toBe(0);
    expect(report.routerIntroduced).toEqual([]);
    expect(report.constraints).toEqual([]);
  });

  it('detours MAINS around the LOGIC pad and SENSE, which keep to the clearance without the rule', async () => {
    const board = fixture('mains-to-logic');
    const free = closestOnLayers(board, await route(board, {}), 'MAINS', ['LOGIC', 'SENSE']);
    expect(Math.min(...free.values())).toBeLessThan(2500);
    const kept = closestOnLayers(board, await route(board, RULES['mains-to-logic']), 'MAINS', ['LOGIC', 'SENSE']);
    expect(Math.min(...kept.values())).toBeGreaterThanOrEqual(2500);
  });

  it('routes HV along the slot, nearer to LV through the air than the creepage distance', async () => {
    const board = fixture('slot');
    const closest = closestOnLayers(board, await route(board, RULES.slot), 'HV', ['LV']);
    expect(Math.min(...closest.values())).toBeLessThan(2500);
  });

  it('takes HV across the wall on an inner layer, where the rule does not apply, and on F without the rule', async () => {
    const board = fixture('inner-layer');
    const across = (wiring: Wiring): string[] => {
      const hv = netNamed(board, 'HV');
      const layers = wiring.wires.filter(({ net, points }) => net === hv && Math.min(...points.map(({ x }) => x)) < 200000 && Math.max(...points.map(({ x }) => x)) > 200000);
      return layers.map(({ layer }) => board.layers[layer]?.name ?? '');
    };
    expect(across(await route(board, {}))).toEqual(['F']);
    const inner = across(await route(board, RULES['inner-layer']));
    expect(inner).toHaveLength(1);
    expect(['In1', 'In2']).toContain(inner[0]);
  });
});
