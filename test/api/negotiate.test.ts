import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AutorouteResult, autoroute, verifySes } from '../../src/index.js';
import { readFixture } from '../helpers/fixtures.js';

const FIXTURES = [
  ...readdirSync(new URL('../fixtures/router/negotiate/', import.meta.url))
    .filter((name) => name.endsWith('.dsn'))
    .map((name) => `router/negotiate/${name}`),
  'router/search/necked.dsn',
];
const NEED_RIP_UP = ['router/negotiate/blocking.dsn', 'router/negotiate/channel.dsn', 'router/search/necked.dsn'];

const illegalOf = ({ diagnostics }: AutorouteResult): string[] => diagnostics.filter(({ code }) => code === 'internal-legality').map(({ message }) => message);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('from DSN to SES', () => {
  it.each(FIXTURES)('routes %s completely and without a violation, the same way every time', async (name) => {
    const dsn = readFixture(name);
    const result = await autoroute(dsn);
    expect([result.status, result.stoppedBy, illegalOf(result)]).toEqual(['complete', 'converged', []]);
    const report = verifySes(dsn, result.ses);
    expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
    expect((await autoroute(dsn)).ses).toBe(result.ses);
  });

  it.each(NEED_RIP_UP)('leaves out a connection of %s without rip-up, instead of breaking a rule', async (name) => {
    const dsn = readFixture(name);
    const result = await autoroute(dsn, { maxPasses: 1 });
    expect([result.status, result.stoppedBy, result.stats.passes, illegalOf(result)]).toEqual(['partial', 'passes', 1, []]);
    const report = verifySes(dsn, result.ses);
    expect([report.unrouted, report.routerIntroduced]).toEqual([1, []]);
  });

  it('is complete with any seed', async () => {
    for (const seed of [0, 2, 3, 4]) {
      for (const name of NEED_RIP_UP) {
        const result = await autoroute(readFixture(name), { seed });
        expect([result.status, illegalOf(result)]).toEqual(['complete', []]);
      }
    }
  });

  it('says which pitch it ended with', async () => {
    const dsn = readFixture('router/negotiate/narrow-channel.dsn');
    expect((await autoroute(dsn)).stats.pitchNm).toBe(50_300);
    const coarse = await autoroute(dsn, { maxLatticeNodes: 20_000 });
    expect([coarse.status, coarse.stats.pitchNm, illegalOf(coarse)]).toEqual(['partial', 101_700, []]);
  });
});

describe('the limits', () => {
  it('throw for fewer nodes than layers', async () => {
    await expect(autoroute(readFixture('router/route/tree.dsn'), { maxLatticeNodes: 1 })).rejects.toBeInstanceOf(RangeError);
  });

  it('end a run that is still negotiating with a legal result', async () => {
    const dsn = readFixture('router/negotiate/narrow-channel.dsn');
    const { stats } = await autoroute(dsn);
    for (const part of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const result = await autoroute(dsn, { effortLimit: Math.floor(stats.expansions * part) });
      expect([result.stoppedBy, illegalOf(result), verifySes(dsn, result.ses).routerIntroduced]).toEqual(['effort', [], []]);
    }
  });

  it('let other tasks run in the middle of a search', async () => {
    // A wall separates the pads, so the only net takes three searches, the last of them over half of the board.
    const dsn = `(pcb wall (resolution um 10) (unit um)
      (structure (layer F (type signal)) (boundary (path pcb 0 0 0 80000 0 80000 -80000 0 -80000 0 0)) (keepout "" (polygon signal 0 40000 0 41000 0 41000 -80000 40000 -80000 40000 0))
        (via V) (rule (width 200) (clearance 200)))
      (placement (component I (place J1 0 0 front 0)))
      (library (image I (pin P 1 5000 -20000) (pin P 2 75000 -20000)) (padstack P (shape (circle F 800))) (padstack V (shape (circle F 600))))
      (network (net A (pins J1-1 J1-2))) (wiring))`;
    // Every look at the clock is a pause. The first run counts them.
    let [looks, abortAt] = [0, Infinity];
    const controller = new AbortController();
    vi.spyOn(performance, 'now').mockImplementation(() => {
      looks += 1;
      if (looks === abortAt) controller.abort();
      return 1000 * looks;
    });
    const { stats } = await autoroute(dsn, { maxPasses: 1 });
    expect(stats.expansions).toBeGreaterThan(300_000);
    expect(looks).toBeGreaterThan(50);

    // After two thirds of them it is in the last search, because most of the nodes are expanded there.
    [looks, abortAt] = [0, Math.floor((2 * looks) / 3)];
    const phases: string[] = [];
    await expect(autoroute(dsn, { maxPasses: 1, signal: controller.signal, onProgress: ({ phase }) => phases.push(phase) })).rejects.toMatchObject({ name: 'AbortError' });
    expect(phases).toEqual(['prepare', 'route']);
  });
});
