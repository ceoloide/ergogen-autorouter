import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ManifestBoard } from '../../src/cli/bench/manifest.js';
import { readFixture } from '../helpers/fixtures.js';
import { CompiledPackage } from './compile.js';

/** Stands in for `autoroute` in the child processes. It appends the options of each call to `calls.txt`, and hangs if FAULT is `hang`. */
const RECORDING_AUTOROUTE = `
import { appendFileSync } from 'node:fs';
import { autoroute as original } from './original.js';
export async function autoroute(dsn, options) {
  appendFileSync('calls.txt', JSON.stringify(options) + '\\n');
  if (process.env.FAULT === 'hang') for (;;);
  return original(dsn, options);
}`;

const NARROW = readFixture('router/access/too-narrow.dsn');

let compiled: CompiledPackage;

const calls = (): unknown[] =>
  compiled
    .read('calls.txt')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown);

beforeEach(() => {
  compiled = new CompiledPackage();
  compiled.write('dist/original.js', compiled.read('dist/autoroute.js'));
  compiled.write('dist/autoroute.js', RECORDING_AUTOROUTE);
});

afterEach(() => {
  compiled.remove();
});

describe('route --max-lattice-nodes', { timeout: 30_000 }, () => {
  beforeEach(() => {
    compiled.write('crossing.dsn', readFixture('router/search/crossing.dsn'));
  });

  it('forwards the number, with the other limits, as options of the router', () => {
    const flags = ['--max-lattice-nodes', '5000000', '--max-passes', '3', '--effort-limit', '900000', '--seed', '4'];
    expect(compiled.run(['route', 'crossing.dsn', '-o', 'a.ses', ...flags]).status).toBe(0);
    expect(calls()).toEqual([{ maxLatticeNodes: 5_000_000, maxPasses: 3, effortLimit: 900_000, seed: 4 }]);
  });

  it('sets no option without the flag', () => {
    compiled.run(['route', 'crossing.dsn', '-o', 'a.ses']);
    expect(calls()).toEqual([{}]);
  });

  it.each(['0', '1.5', '1e6', 'many', ''])('exits with 2 for the value "%s", without a call of the router', (value) => {
    const { status, stdout, stderr } = compiled.run(['route', 'crossing.dsn', '-o', 'a.ses', '--max-lattice-nodes', value]);
    expect({ status, stdout }).toEqual({ status: 2, stdout: '' });
    expect(stderr).toContain(value === '' ? 'UsageError' : `UsageError: --max-lattice-nodes must be a positive whole number, not "${value}"`);
    expect(() => compiled.read('calls.txt')).toThrow('ENOENT');
  });

  it('exits with 2 for a negative number', () => {
    const { status, stderr } = compiled.run(['route', 'crossing.dsn', '-o', 'a.ses', '--max-lattice-nodes=-1']);
    expect(status).toBe(2);
    expect(stderr).toContain('UsageError: --max-lattice-nodes must be a positive whole number, not "-1"');
  });

  it('exits with 2 for a missing value', () => {
    const { status, stderr } = compiled.run(['route', 'crossing.dsn', '-o', 'a.ses', '--max-lattice-nodes']);
    expect(status).toBe(2);
    expect(stderr).toContain('UsageError');
  });

  it('exits with 2 if the number is too small for the board', () => {
    const { status, stderr } = compiled.run(['route', 'crossing.dsn', '-o', 'a.ses', '--max-lattice-nodes', '1']);
    expect(status).toBe(2);
    expect(stderr).toContain('RangeError');
  });
});

describe('bench route resource flags', { timeout: 60_000 }, () => {
  const board = (id: string): ManifestBoard => ({
    id,
    tier: 'A',
    canary: false,
    sha256: '',
    dsnLayers: 2,
    planeCount: 0,
    baselineClean: true,
    timeoutSeconds: 60,
    deferred: false,
  });
  const ledger = (...boards: string[]): string =>
    compiled.write('other-ledger.json', JSON.stringify({ schemaVersion: 1, entries: boards.map((id) => ({ board: id, reason: 'a test', approvedBy: 'a test' })) }));
  const route = (args: readonly string[] = [], fault = '') =>
    compiled.run(['bench', 'route', '--pcbench-dir', 'pcbench', '--set', 'a-2l-noplane', '--jobs', '1', ...args], { FAULT: fault });

  beforeEach(() => {
    compiled.write('bench/pcbench-manifest.json', JSON.stringify({ schemaVersion: 1, baselineVersion: '2.6.0', boards: [board('crossing'), board('narrow')] }));
    compiled.write('bench/parity-ledger.json', JSON.stringify({ schemaVersion: 1, entries: [] }));
    compiled.write('pcbench/crossing/unrouted.dsn', readFixture('router/search/crossing.dsn'));
    compiled.write('pcbench/narrow/unrouted.dsn', NARROW);
  });

  it('forwards the limits of the flags to the router of each board', () => {
    route(['--board', 'crossing', '--effort-limit', '800000', '--max-passes', '6', '--max-lattice-nodes', '4000000']);
    expect(calls()).toEqual([{ effortLimit: 800_000, maxPasses: 6, maxLatticeNodes: 4_000_000 }]);
  });

  it('forwards them with the rules of the flags, and through the worker protocol', () => {
    route(['--board', 'crossing', '--via-worker', '--edge-clearance', '300', '--max-passes', '4']);
    const [direct, worker] = calls();
    expect(direct).toEqual({ edgeClearance: 300, maxPasses: 4 });
    expect(worker).toMatchObject({ edgeClearance: 300, maxPasses: 4 }); // The worker protocol adds the signal.
  });

  it('sets no limit without the flags', () => {
    route(['--board', 'crossing']);
    expect(calls()).toEqual([{}]);
  });

  it('takes 0 as the number of passes and of effort, as route does', () => {
    route(['--board', 'crossing', '--max-passes', '0', '--effort-limit', '0']);
    expect(calls()).toEqual([{ maxPasses: 0, effortLimit: 0 }]);
  });

  it('ends a board after --timeout-seconds in place of the budget of the manifest', () => {
    const { status, stdout } = route(['--board', 'crossing', '--timeout-seconds', '1'], 'hang');
    expect(status).toBe(1);
    expect(stdout).toContain('NOT CLEAN crossing: no result after 1 s\n');
  });

  it('keeps the budget of the manifest without the flag', () => {
    compiled.write('bench/pcbench-manifest.json', JSON.stringify({ schemaVersion: 1, baselineVersion: '2.6.0', boards: [{ ...board('crossing'), timeoutSeconds: 2 }] }));
    expect(route([], 'hang').stdout).toContain('NOT CLEAN crossing: no result after 2 s\n');
  });

  it('reads the parity ledger of --ledger in place of the committed one', () => {
    expect(route().status).toBe(1);
    expect(route(['--ledger', ledger('narrow')]).status).toBe(0);
    expect(route(['--ledger', ledger('narrow')]).stdout).toContain('1 excused by the ledger');
    expect(route(['--ledger', ledger('narrow'), '--report-only']).stdout).toContain('0 excused by the ledger');
  });

  it('exits with 2 for a ledger that is not there, before any board is routed', () => {
    const { status, stderr } = route(['--ledger', join(compiled.root, 'missing.json')]);
    expect(status).toBe(2);
    expect(stderr).toContain('ENOENT');
    expect(() => compiled.read('calls.txt')).toThrow('ENOENT');
  });

  it('exits with 2 for a ledger that is not JSON, before any board is routed', () => {
    const { status, stderr } = route(['--ledger', compiled.write('bad-ledger.json', '{')]);
    expect(status).toBe(2);
    expect(stderr).toContain('SyntaxError');
    expect(() => compiled.read('calls.txt')).toThrow('ENOENT');
  });

  it.each([
    ['--effort-limit=-1', '', '--effort-limit must be a whole number'],
    ['--effort-limit', '1.5', '--effort-limit must be a whole number'],
    ['--max-passes', 'x', '--max-passes must be a whole number'],
    ['--max-lattice-nodes', '0', '--max-lattice-nodes must be a positive whole number'],
    ['--max-lattice-nodes', '2.5', '--max-lattice-nodes must be a positive whole number'],
    ['--timeout-seconds', '0', '--timeout-seconds must be a positive whole number'],
    ['--timeout-seconds', 'soon', '--timeout-seconds must be a positive whole number'],
  ])('exits with 2 for %s %s, before any board is routed', (flag, value, message) => {
    const { status, stderr } = route(value === '' ? [flag] : [flag, value]);
    expect(status).toBe(2);
    expect(stderr).toContain(`UsageError: ${message}`);
    expect(() => compiled.read('calls.txt')).toThrow('ENOENT');
  });

  it('exits with 2 for a flag without a value', () => {
    expect(route(['--ledger']).status).toBe(2);
    expect(route(['--timeout-seconds']).status).toBe(2);
  });
});
