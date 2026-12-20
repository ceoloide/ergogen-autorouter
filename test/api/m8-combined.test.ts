import { beforeAll, describe, expect, it } from 'vitest';
import { gap } from '../../src/geom/distance.js';
import { capsule } from '../../src/geom/shapes.js';
import { type AutorouteResult, type RuleOptions, autoroute, createWorkerClient, verifySes } from '../../src/index.js';
import type { Board, Via, Wire } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { viaPlaneLayers } from '../../src/router/planes.js';
import { parseSes } from '../../src/ses/parse.js';
import { InProcessWorker } from '../../src/worker/in-process.js';
import { readFixture } from '../helpers/fixtures.js';

/**
 * A board of 60 × 40 mm with the layers F, GND (a power layer with a plane of GND), In2, In3, In4 and B, every class
 * 200 µm wide with a clearance of 200 µm, all lengths in µm:
 * - GND between three pads on F, left and right of an input wire of A from (6000, -700) to (6000, -14000), with a
 *   blind via from F to GND as its only via;
 * - X from a pad on In2 at (16000, -4000) to one on In3 at (26000, -10000), with a buried via from In2 to In3;
 * - HV from (49000, -10000) to (49000, -20000) on F, and LV at x = 51500 with an input wire between its pads, behind a
 *   500 wide slot from y = -3000 to -27000: 2500 apart through the air, much further over the surface;
 * - the differential pair DP_P from (2000, -17650) to (28000, -17650), and DP_N from (2000, -18350) to (28800, -18350);
 * - the bus BUS0 to BUS3, 1500 apart from y = -26000 down, all from x = 2000, to x = 20000, 23000, 26000 and 29000.
 */
const DSN = readFixture('m8-combined/board.dsn');

const PAIR = { name: 'DP', positive: 'DP_P', negative: 'DP_N', gapUm: 200, widthUm: 250 } as const;
const BUS = { name: 'bus', nets: ['BUS0', 'BUS1', 'BUS2', 'BUS3'], toleranceUm: 50 } as const;
const CREEPAGE = { netsA: ['HV'], netsB: ['LV'], clearanceUm: 3000 } as const;
const RULES: RuleOptions = { creepageRules: [CREEPAGE], diffPairs: [{ ...PAIR, maxSkewUm: 25 }], matchGroups: [BUS] };

const { board } = loadBoard(DSN, RULES);

interface Routed {
  readonly result: AutorouteResult;
  of(net: string): { readonly wires: readonly Wire[]; readonly vias: readonly Via[] };
}

function routedOf(result: AutorouteResult, on: Board = board): Routed {
  const routed = parseSes(result.ses, on).content?.routed;
  if (routed === undefined) throw new Error('the SES cannot be read');
  const ofNet = (name: string) => (item: Wire | Via): boolean => on.nets[item.net ?? -1]?.name === name;
  return { result, of: (net) => ({ wires: routed.wires.filter(ofNet(net)), vias: routed.vias.filter(ofNet(net)) }) };
}

const layersOf = (wires: readonly Wire[]): (string | undefined)[] => [...new Set(wires.map(({ layer }) => board.layers[layer]?.name))].sort();
const padstacksOf = (vias: readonly Via[]): (string | undefined)[] => [...new Set(vias.map(({ via }) => board.vias[via]?.name))].sort();

describe('a six-layer board under every advanced rule together', { timeout: 120_000 }, () => {
  let routed: Routed;
  beforeAll(async () => {
    routed = routedOf(await autoroute(DSN, RULES));
  });

  it('is routed complete and clean, with every length and skew on target, the same every time and through the worker', async () => {
    const { result } = routed;
    expect([result.status, result.stoppedBy, result.diagnostics]).toEqual(['complete', 'converged', []]);
    expect([result.report.unrouted, result.report.routerIntroduced, result.report.constraints]).toEqual([0, [], []]);
    const report = verifySes(DSN, result.ses, RULES);
    expect([report.unrouted, report.routerIntroduced, report.preExisting, report.constraints]).toEqual([0, [], [], []]);
    expect((await autoroute(DSN, RULES)).ses).toBe(result.ses);
    expect((await createWorkerClient(new InProcessWorker()).route(DSN, RULES)).ses).toBe(result.ses);
  });

  it('drops GND into its plane by blind vias, and takes X from In2 to In3 by a buried one', () => {
    const ground = routed.of('GND');
    expect([padstacksOf(ground.vias), layersOf(ground.wires)]).toEqual([['BlindTop'], ['F']]);
    for (const { net, at, via } of ground.vias) {
      const padstack = board.vias[via];
      expect(viaPlaneLayers(board, net ?? -1, at, (padstack?.diameter ?? 0) / 2, padstack?.layers)).toEqual([1]);
    }
    const inner = routed.of('X');
    expect([padstacksOf(inner.vias), layersOf(inner.wires)]).toEqual([['Buried'], ['In2', 'In3']]);
  });

  it('runs HV on F closer to LV through the air than the creepage distance, which the slot makes legal', () => {
    const hv = routed.of('HV').wires;
    expect(layersOf(hv)).toEqual(['F']);
    const lv = capsule({ x: 515_000, y: -100_000 }, { x: 515_000, y: -200_000 }, 1250);
    const nearest = Math.min(...hv.flatMap(({ points, width }) => points.slice(1).map((b, index) => gap(capsule(points[index] ?? b, b, width / 2), lv))));
    expect(nearest).toBeLessThan(30_000);
    const withoutSlot = DSN.replace(/\n {4}\(keepout "" \(polygon signal [^\n]*\)\)/, '');
    expect(withoutSlot).not.toBe(DSN);
    expect(verifySes(withoutSlot, routed.result.ses, RULES).routerIntroduced.map(({ kind }) => kind)).toContain('creepage');
  });

  it('routes the pair at its own width, and lengthens wires so that the skew and the bus match, which they do not untuned', async () => {
    for (const net of ['DP_P', 'DP_N']) expect(new Set(routed.of(net).wires.map(({ width }) => width))).toEqual(new Set([2500]));
    // Without the rules for the skew and the bus, the router leaves the wires as short as they are.
    const untuned = await autoroute(DSN, { creepageRules: [CREEPAGE], diffPairs: [PAIR] });
    expect(untuned.report.constraints).toEqual([]);
    const missed = verifySes(DSN, untuned.ses, RULES).constraints.map(({ kind, nets }) => `${kind} ${nets.map((net) => board.nets[net]?.name).join(' ')}`);
    expect(missed).toEqual(['diff-pair-skew DP_P DP_N', 'length-match BUS0', 'length-match BUS1', 'length-match BUS2']);
  });
});
