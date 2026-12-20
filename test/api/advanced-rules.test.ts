import { describe, expect, it } from 'vitest';
import { type RuleOptions, autoroute, createWorkerClient, verifyDsn, verifySes } from '../../src/index.js';
import { EMPTY_WIRING, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { resolveRules } from '../../src/model/rules.js';
import { DEFAULT_SEED } from '../../src/router/net-order.js';
import { createRouteSession } from '../../src/router/route.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { InProcessWorker } from '../../src/worker/in-process.js';
import { readFixture } from '../helpers/fixtures.js';

// The six-layer board of `m8-combined.test.ts`. The input wire of A runs 13300 µm from pad to pad; BUS0 to BUS3 run
// from x = 2000 to x = 20000, 23000, 26000 and 29000 µm.
const DSN = readFixture('m8-combined/board.dsn');
const BUS: RuleOptions = { matchGroups: [{ name: 'bus', nets: ['BUS0', 'BUS1', 'BUS2', 'BUS3'], toleranceUm: 50 }] };

describe('the advanced rule options', { timeout: 60_000 }, () => {
  it('report a length that cannot be met as a constraint and a warning, not a violation, and nothing is removed for it', async () => {
    const options: RuleOptions = { ...BUS, lengthRules: [{ net: 'BUS3', maxUm: 1000 }] };
    const result = await autoroute(DSN, options);
    expect([result.status, result.report.unrouted, result.report.routerIntroduced]).toEqual(['complete', 0, []]);
    const [issue, ...others] = result.report.constraints;
    expect([issue?.kind, issue?.nets, issue?.targetUm, others]).toEqual(['length-max', [10], 1000, []]);
    // About the 27000 µm from pad to pad, which no wire of BUS3 can be shorter than by much.
    expect(issue?.actualUm).toBeGreaterThan(26_000);
    expect(issue?.actualUm).toBeLessThan(27_000);
    expect(result.diagnostics.map(({ code }) => code)).toEqual(['length-unmet']);
    expect(verifySes(DSN, result.ses, options).constraints).toEqual(result.report.constraints);
    const viaWorker = await createWorkerClient(new InProcessWorker()).route(DSN, options);
    expect([viaWorker.ses, viaWorker.report.constraints]).toEqual([result.ses, result.report.constraints]);
  });

  it('are checked by verifyDsn on the wiring of the DSN, and add no constraint when there are none', () => {
    expect(verifyDsn(DSN).constraints).toEqual([]);
    expect(verifyDsn(DSN, { lengthRules: [{ net: 'A', minUm: 13_300, maxUm: 13_300 }] }).constraints).toEqual([]);
    expect(verifyDsn(DSN, { lengthRules: [{ net: 'A', minUm: 20_000 }] }).constraints).toEqual([{ kind: 'length-min', nets: [1], actualUm: 13_300, targetUm: 20_000 }]);
  });

  it('that name a net the board does not have are rejected, also by the worker', async () => {
    const options: RuleOptions = { diffPairs: [{ positive: 'DP_P', negative: 'NOPE', gapUm: 200 }] };
    const message = 'diffPairs[0]: the board has no net "NOPE"';
    await expect(autoroute(DSN, options)).rejects.toThrow(new RangeError(message));
    await expect(createWorkerClient(new InProcessWorker()).route(DSN, options)).rejects.toMatchObject({ name: 'RangeError', message });
  });
});

const WALL = Array.from({ length: 12 }, (_, index) => `W${index + 1}`);

// The fixtures of the router tests of each advanced rule, and the rules that those tests give them.
const FEATURES: readonly (readonly [string, RuleOptions])[] = [
  ['creepage/mains-to-logic', { creepageRules: [{ netsA: ['MAINS'], netsB: ['LOGIC', 'SENSE'], clearanceUm: 2500 }] }],
  ['creepage/slot', { creepageRules: [{ netsA: ['HV'], netsB: ['LV'], clearanceUm: 3000 }] }],
  ['creepage/inner-layer', { creepageRules: [{ netsA: ['HV'], netsB: WALL, clearanceUm: 2500 }] }],
  ['diff-pair/usb-2l', { diffPairs: [{ name: 'USB', positive: 'D+', negative: 'D-', gapUm: 180, widthUm: 250, maxUncoupledLengthUm: 5000 }] }],
  [
    'diff-pair/vias-4l',
    {
      diffPairs: [
        { positive: 'A+', negative: 'A-', gapUm: 200, maxUncoupledLengthUm: 5000 },
        { positive: 'B+', negative: 'B-', gapUm: 250, widthUm: 200, maxUncoupledLengthUm: 5000 },
      ],
    },
  ],
  [
    'diff-pair/congestion',
    {
      diffPairs: [
        { positive: 'P1', negative: 'N1', gapUm: 200, maxUncoupledLengthUm: 5000 },
        { positive: 'P2', negative: 'N2', gapUm: 200, maxUncoupledLengthUm: 5000 },
      ],
    },
  ],
  [
    'meander/board',
    {
      creepageRules: [{ netsA: ['HV'], netsB: ['LV'], clearanceUm: 1500 }],
      diffPairs: [{ positive: 'DP_P', negative: 'DP_N', gapUm: 250, maxSkewUm: 25 }],
      lengthRules: [{ net: 'SINGLE', minUm: 33_000 }, { net: 'DIAG', minUm: 31_000 }],
      matchGroups: [{ name: 'bus', nets: ['BUS0', 'BUS1', 'BUS2', 'BUS3'], toleranceUm: 50 }],
    },
  ],
];

describe('autoroute under the advanced rule options', { timeout: 60_000 }, () => {
  it.each(FEATURES)('routes %s complete and clean, with every target met, the same through the worker', async (name, options) => {
    const dsn = readFixture(`router/${name}.dsn`);
    const result = await autoroute(dsn, options);
    expect([result.status, result.diagnostics]).toEqual(['complete', []]);
    expect([result.report.unrouted, result.report.routerIntroduced, result.report.constraints]).toEqual([0, [], []]);
    expect((await createWorkerClient(new InProcessWorker()).route(dsn, options)).ses).toBe(result.ses);
  });
});

describe('a route session with length rules', { timeout: 60_000 }, () => {
  const { board } = loadBoard(DSN, BUS);
  const limits = { seed: DEFAULT_SEED, maxPasses: 100, effortLimit: Infinity, timeLimitMs: null, maxLatticeNodes: Infinity };
  const lobesOf = ({ wires }: Wiring, net: string): number =>
    wires.filter((wire) => board.nets[wire.net ?? -1]?.name === net).reduce((sum, { points }) => sum + points.length - 2, 0);

  it('lengthens its wiring, and a dropped lengthened wire rips only its own connection, after which the rest is tuned again', async () => {
    const session = createRouteSession(board, resolveRules(board, BUS), netConnectivity(board, EMPTY_WIRING), limits);
    await session.run({});
    const tuned = session.wiring();
    expect(verifyBoard(board, tuned, BUS)).toMatchObject({ unrouted: 0, routerIntroduced: [], constraints: [] });
    expect(['BUS0', 'BUS1', 'BUS2', 'BUS3'].map((net) => lobesOf(tuned, net) > 0)).toEqual([true, true, true, false]);

    const lengthened = tuned.wires.findIndex((wire) => board.nets[wire.net ?? -1]?.name === 'BUS0' && wire.points.length > 2);
    expect(session.drop([{ kind: 'wire', index: lengthened }])).toBe(1);
    const after = session.wiring();
    const report = verifyBoard(board, after, BUS);
    expect([report.unrouted, report.routerIntroduced, report.constraints]).toEqual([1, [], []]);
    expect(report.nets.filter(({ unrouted }) => unrouted > 0).map(({ net }) => board.nets[net]?.name)).toEqual(['BUS0']);
    expect(['BUS1', 'BUS2'].map((net) => lobesOf(after, net) > 0)).toEqual([true, true]);
    expect(() => session.drop([{ kind: 'wire', index: after.wires.length }])).toThrow(RangeError);
  });
});
