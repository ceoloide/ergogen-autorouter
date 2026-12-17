import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFixture } from '../helpers/fixtures.js';
import { CompiledPackage } from './compile.js';

/** Stands in for `autoroute` in the child processes. Only the worker protocol passes a signal, so FAULT can tell the two apart. */
const FAULTY_AUTOROUTE = `
import { autoroute as original } from './original.js';
export async function autoroute(dsn, options) {
  const isWorker = options.signal !== undefined;
  const fault = process.env.FAULT;
  if (fault === 'failure' || (fault === 'worker failure' && isWorker)) throw new RangeError('a test');
  if (fault === 'worker hang' && isWorker) for (;;);
  const result = await original(dsn, options);
  return fault === 'difference' && isWorker ? { ...result, ses: result.ses + '\\n' } : result;
}`;

describe('bench route --via-worker', { timeout: 60_000 }, () => {
  let compiled: CompiledPackage;
  const bench = (args: readonly string[], fault = '') =>
    compiled.run(['bench', 'route', '--pcbench-dir', 'pcbench', '--set', 'a-2l-noplane', '--via-worker', ...args], { FAULT: fault });
  const figure = (differing: number, compared: number): string => `boards that differ through the worker protocol: ${differing} of ${compared} compared\n`;

  /** The router cannot connect all of `narrow`. */
  beforeEach(() => {
    compiled = new CompiledPackage();
    compiled.write('dist/original.js', compiled.read('dist/autoroute.js'));
    compiled.write('dist/autoroute.js', FAULTY_AUTOROUTE);
    const boards = ['crossing', 'narrow'].map((id) => ({ id, tier: 'A', canary: false, sha256: '', dsnLayers: 2, planeCount: 0, baselineClean: true, timeoutSeconds: 5, deferred: false }));
    compiled.write('bench/pcbench-manifest.json', JSON.stringify({ schemaVersion: 1, baselineVersion: '2.6.0', boards }));
    compiled.write('bench/parity-ledger.json', JSON.stringify({ schemaVersion: 1, entries: [{ board: 'crossing', reason: 'a test', approvedBy: 'a test' }] }));
    compiled.write('pcbench/crossing/unrouted.dsn', readFixture('router/search/crossing.dsn'));
    compiled.write('pcbench/narrow/unrouted.dsn', readFixture('router/access/too-narrow.dsn'));
  });

  afterEach(() => {
    compiled.remove();
  });

  it('routes each board a second time, and finds the same bytes, whether the board is clean or not', () => {
    const { status, stdout, stderr } = bench(['--report-only']);
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stdout).toContain('NOT CLEAN narrow: partial, 1 unrouted\nclean: 1 of 2 boards');
    expect(stdout).toContain(`(1 runs each)\n${figure(0, 2)}`);
    for (const board of ['crossing', 'narrow']) {
      expect(compiled.read(`bench-out/route/via-worker/${board}.ses`)).toBe(compiled.read(`bench-out/route/${board}.ses`));
    }
  });

  it.each([
    ['another SES', 'difference'],
    ['a failure only there', 'worker failure'],
  ])('misses the gate at any setting for %s', (_case, fault) => {
    for (const relaxed of [[], ['--min-clean', '0'], ['--report-only'], ['--repeat', '2', '--report-only']]) {
      const { status, stdout } = bench(['--board', 'crossing', ...relaxed], fault);
      expect(status).toBe(1);
      expect(stdout).toContain('DIFFERS crossing: not the same SES through the worker protocol\n');
      expect(stdout).toContain('clean: 0 of 1 boards');
      expect(stdout).toContain('boards that differ between runs: 0');
      expect(stdout).toContain(figure(1, 1));
    }
  });

  it('finds no difference in a board that fails in the same way', () => {
    const { status, stdout } = bench(['--board', 'crossing', '--report-only'], 'failure');
    expect(status).toBe(0);
    expect(stdout).toContain('NOT CLEAN crossing: a test\n');
    expect(stdout).toContain(figure(0, 1));
  });

  it('does not count a board as compared if it runs out of time', () => {
    const { status, stdout } = bench(['--board', 'crossing', '--report-only'], 'worker hang');
    expect(status).toBe(0);
    expect(stdout).toContain('NOT CLEAN crossing: no result after 5 s\n');
    expect(stdout).toContain(figure(0, 0));
  });
});
