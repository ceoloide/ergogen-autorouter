import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AutorouteOptions, type AutorouteResult, DsnParseError, type RouteProgress, UnsupportedBoardError, autoroute, verifyDsn, verifySes } from '../../src/index.js';
import { loadBoard } from '../../src/model/load.js';
import type { Occupancy } from '../../src/router/occupancy.js';
import { parseSes } from '../../src/ses/parse.js';
import { readFixture } from '../helpers/fixtures.js';
import { withoutTimings } from '../helpers/result.js';

/** Makes the router blind to the copper that it has laid, so that nets cross and the final check has work to do. */
const blindfold = vi.hoisted(() => ({ on: false }));
vi.mock(import('../../src/router/occupancy.js'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createOccupancy: (...args: Parameters<typeof original.createOccupancy>): Occupancy => {
      const occupancy = original.createOccupancy(...args);
      return blindfold.on ? { ...occupancy, wire: () => 0, via: () => 0, entry: () => 0 } : occupancy;
    },
  };
});

const FIXTURES = readdirSync(new URL('../fixtures/router/route/', import.meta.url))
  .filter((name) => name.endsWith('.dsn'))
  .map((name) => `router/route/${name}`);
const tree = readFixture('router/route/tree.dsn');

const codesOf = ({ diagnostics }: AutorouteResult): string[] => diagnostics.map(({ code }) => code);
const illegalOf = (result: AutorouteResult): string[] => codesOf(result).filter((code) => code === 'internal-legality');

afterEach(() => {
  blindfold.on = false;
  vi.restoreAllMocks();
});

describe('from DSN to SES', () => {
  it.each([...FIXTURES, 'router/search/crossing.dsn'])('routes %s completely and without a violation', async (name) => {
    const dsn = readFixture(name);
    expect(verifyDsn(dsn).unrouted).toBeGreaterThan(0);
    const result = await autoroute(dsn);
    expect([result.status, result.stoppedBy, illegalOf(result)]).toEqual(['complete', 'converged', []]);
    const report = verifySes(dsn, result.ses);
    expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
    expect(result.report).toEqual(report);
  });

  it('keeps the wiring of the DSN', async () => {
    const dsn = readFixture('router/route/keys.dsn');
    const { board } = loadBoard(dsn);
    expect(board.wiring.wires).toHaveLength(2);
    const { ses } = await autoroute(dsn);
    expect(parseSes(ses, board).content?.echoed).toEqual(board.wiring);
  });

  it('is partial when a connection is missing, and says which in the report', async () => {
    const dsn = readFixture('router/access/too-narrow.dsn');
    const result = await autoroute(dsn);
    expect([result.status, result.stoppedBy, result.report.unrouted]).toEqual(['partial', 'converged', 1]);
    expect(result.report).toEqual(verifySes(dsn, result.ses));
  });

  it('follows the rule options', async () => {
    const dsn = readFixture('router/access/too-narrow.dsn');
    const options = { minNeckWidth: 99.6 };
    const result = await autoroute(dsn, options);
    expect([result.status, illegalOf(result)]).toEqual(['complete', []]);
    expect(result.report).toEqual(verifySes(dsn, result.ses, options));
  });

  it('returns the statistics and the warnings of the input', async () => {
    const { stats } = await autoroute(tree);
    expect(stats).toEqual({ passes: 1, expansions: expect.any(Number), pitchNm: 101_700 });
    expect((await autoroute(tree, { maxLatticeNodes: 10_000 })).stats.pitchNm).toBeGreaterThan(101_700);
    const adopted = readFixture('model/normalise/netless-pad-adopted.dsn');
    expect((await autoroute(adopted)).diagnostics).toEqual(loadBoard(adopted).diagnostics);
    expect(loadBoard(adopted).diagnostics.length).toBeGreaterThan(0);
  });

  it('needs no options, and takes undefined for the default', async () => {
    const options = { seed: undefined, maxPasses: undefined, effortLimit: undefined, timeLimitMs: undefined, maxLatticeNodes: undefined };
    expect(withoutTimings(await autoroute(tree, options as unknown as AutorouteOptions))).toEqual(withoutTimings(await autoroute(tree, { seed: 1 })));
  });
});

describe('the result', () => {
  it('is the same every time, with and without progress reports, and however often the router pauses', async () => {
    const pauses = vi.spyOn(globalThis, 'setTimeout');
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const plain = withoutTimings(await autoroute(tree));
    expect(pauses).not.toHaveBeenCalled();
    const reports: RouteProgress[] = [];
    expect(withoutTimings(await autoroute(tree, { onProgress: (progress) => reports.push(progress) }))).toEqual(plain);
    expect(reports.length).toBeGreaterThan(2);
    let now = 0;
    clock.mockImplementation(() => (now += 1000));
    expect(withoutTimings(await autoroute(tree))).toEqual(plain);
    expect(pauses.mock.calls.length).toBeGreaterThan(10);
  });

  it('is complete and legal with any seed', async () => {
    for (const seed of [0, 2, 3]) {
      const result = await autoroute(readFixture('router/route/keys.dsn'), { seed });
      expect([result.status, illegalOf(result)]).toEqual(['complete', []]);
    }
  });

  it.each<[AutorouteResult['stoppedBy'], AutorouteOptions]>([
    ['passes', { maxPasses: 0 }],
    ['effort', { effortLimit: 2000 }],
    ['time', { timeLimitMs: 0 }],
  ])('is partial but legal when it is stopped by %s', async (stoppedBy, options) => {
    const result = await autoroute(tree, options);
    expect([result.status, result.stoppedBy, result.report.routerIntroduced]).toEqual(['partial', stoppedBy, []]);
    expect(result.report).toEqual(verifySes(tree, result.ses));
    if (stoppedBy !== 'time') expect((await autoroute(tree, options)).ses).toBe(result.ses);
  });
});

describe('the final check', () => {
  it.each(['router/search/crossing.dsn', 'router/route/tree.dsn', 'router/route/keys.dsn'])('removes every connection with a violation: %s', async (name) => {
    blindfold.on = true;
    const dsn = readFixture(name);
    const result = await autoroute(dsn);
    expect(illegalOf(result).length).toBeGreaterThan(0);
    expect(result.status).toBe('partial');
    const report = verifySes(dsn, result.ses);
    expect(report.routerIntroduced).toEqual([]);
    expect(report.unrouted).toBeGreaterThan(0);
    expect(result.report).toEqual(report);
  });

  it('names the nets and the place', async () => {
    blindfold.on = true;
    const { diagnostics } = await autoroute(readFixture('router/search/crossing.dsn'));
    expect(diagnostics).toEqual([
      { severity: 'warning', code: 'internal-legality', message: expect.stringMatching(/^short violation at \([\d.]+, -[\d.]+\) µm: .*"A" and "B"/) },
    ]);
  });
});

describe('a call that fails', () => {
  it('rejects with the diagnostics of the DSN', async () => {
    const unreadable = await autoroute('(pcb').catch((error: unknown) => error);
    expect(unreadable).toBeInstanceOf(DsnParseError);
    expect(unreadable).toMatchObject({ diagnostics: [{ severity: 'error' }] });
    const unsupported = await autoroute(readFixture('dsn/dialect.dsn')).catch((error: unknown) => error);
    expect(unsupported).toBeInstanceOf(UnsupportedBoardError);
    expect((unsupported as UnsupportedBoardError).diagnostics.some(({ severity }) => severity === 'error')).toBe(true);
  });

  const expectAbort = async (result: Promise<AutorouteResult>): Promise<void> => {
    const error = await result.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(DOMException);
    expect(error).toMatchObject({ name: 'AbortError' });
  };

  it('rejects with an AbortError when the signal is aborted before the start, whatever the reason is', async () => {
    await expectAbort(autoroute('(pcb', { signal: AbortSignal.abort(new Error('another reason')) }));
  });

  it.each(['prepare', 'route', 'finalize'] as const)('rejects with an AbortError when the signal is aborted in the phase %s', async (phase) => {
    const controller = new AbortController();
    const phases: string[] = [];
    const onProgress = (progress: RouteProgress): void => {
      phases.push(progress.phase);
      if (progress.phase === phase) controller.abort();
    };
    await expectAbort(autoroute(tree, { signal: controller.signal, onProgress }));
    expect(phases.at(-1)).toBe(phase);
    expect(phases.filter((other) => other === phase)).toHaveLength(1);
  });

  it('lets another task abort it while it routes', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000));
    const controller = new AbortController();
    const phases: string[] = [];
    const result = autoroute(tree, { signal: controller.signal, onProgress: ({ phase }) => phases.push(phase) });
    setTimeout(() => controller.abort(), 0);
    await expectAbort(result);
    expect(phases).not.toContain('finalize');
  });
});
