import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccessLedger } from '../../src/cli/bench/access.js';
import { type ManifestBoard, readManifest } from '../../src/cli/bench/manifest.js';
import { readFixture } from '../helpers/fixtures.js';
import { CompiledPackage } from './compile.js';

it('the committed ledger is empty: each entry needs the operator', () => {
  const ledger = JSON.parse(readFileSync(new URL('../../bench/access-ledger.json', import.meta.url), 'utf8')) as AccessLedger;
  expect(ledger).toEqual({ schemaVersion: 1, entries: [] });
});

it('the gate set has the 117 boards of Tier A with two layers and no plane', () => {
  expect(readManifest().boards.filter(({ tier, dsnLayers, planeCount, baselineClean }) => tier === 'A' && dsnLayers === 2 && planeCount === 0 && baselineClean)).toHaveLength(117);
});

describe('bench access', { timeout: 30_000 }, () => {
  const board = (id: string, tier: ManifestBoard['tier']): ManifestBoard => ({
    id,
    tier,
    canary: false,
    sha256: '',
    dsnLayers: 2,
    planeCount: 0,
    baselineClean: true,
    timeoutSeconds: 60,
    deferred: false,
  });
  let compiled: CompiledPackage;
  const access = (...args: string[]) => compiled.run(['bench', 'access', '--pcbench-dir', 'pcbench', ...args]);
  const writeLedger = (entries: AccessLedger['entries']): void => void compiled.write('bench/access-ledger.json', JSON.stringify({ schemaVersion: 1, entries }));

  beforeEach(() => {
    compiled = new CompiledPackage();
    compiled.write('bench/pcbench-manifest.json', JSON.stringify({ schemaVersion: 1, baselineVersion: '2.6.0', boards: [board('edge', 'A'), board('narrow', 'B'), board('neck', 'A')] }));
    writeLedger([]);
    for (const [id, name] of [['edge', 'blocked-center'], ['narrow', 'too-narrow'], ['neck', 'necked-center']]) {
      compiled.write(`pcbench/${id}/unrouted.dsn`, readFixture(`router/access/${name}.dsn`));
    }
  });

  afterEach(() => {
    compiled.remove();
  });

  it('prints the census of the set by kind', () => {
    const { status, stdout, stderr } = access('--set', 'a-2l-noplane');
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stdout.split('\n')).toEqual([
      'access of 8 terminals on 2 boards:',
      '  full-width-center: 3 on 2 boards',
      '  on-net-node: 0 on 0 boards',
      '  necked-center: 3 on 1 boards, widest entry of each 199.6 µm',
      '  necked-edge: 2 on 1 boards, widest entry of each 188 µm',
      '  in-plane: 0 on 0 boards',
      '  necked-to-plane: 0 on 0 boards',
      '  none: 0 on 0 boards',
      '  refined to k = 8: 0 boards',
      'bench access: gate met',
      '',
    ]);
  });

  it('counts the pads in planes and the necks to them, and lists only those outside as restricted', () => {
    compiled.write('pcbench/neck/unrouted.dsn', readFixture('router/planes/necked-to-plane.dsn'));
    const { status, stdout } = access('--board', 'neck');
    expect(status).toBe(0);
    expect(stdout).toContain('  full-width-center: 2 on 1 boards\n');
    expect(stdout).toContain('  in-plane: 1 on 1 boards\n');
    expect(stdout).toContain('  necked-to-plane: 1 on 1 boards, widest entry of each 599.6 µm\n');
    const { boards } = JSON.parse(compiled.read('bench-out/access.json')) as { boards: object[] };
    expect(boards).toMatchObject([{ counts: { 'in-plane': 1, 'necked-to-plane': 1 }, restricted: [{ pad: 'J1-g1', kind: 'necked-to-plane', width: 5996 }] }]);
  });

  it('counts a whole board at k = 8 if a terminal has no access at k = 4', () => {
    compiled.write('pcbench/edge/unrouted.dsn', readFixture('router/access/tight-channel.dsn'));
    const { status, stdout } = access('--set', 'a-2l-noplane');
    expect(status).toBe(0);
    expect(stdout.split('\n')).toEqual([
      'REFINED edge to k = 8, no access at k = 4: J1-a1',
      'access of 8 terminals on 2 boards:',
      // At k = 4, pad a2 of the refined board is only necked-center.
      '  full-width-center: 5 on 2 boards',
      '  on-net-node: 0 on 0 boards',
      '  necked-center: 3 on 1 boards, widest entry of each 199.6 µm',
      '  necked-edge: 0 on 0 boards',
      '  in-plane: 0 on 0 boards',
      '  necked-to-plane: 0 on 0 boards',
      '  none: 0 on 0 boards',
      '  refined to k = 8: 1 boards',
      'bench access: gate met',
      '',
    ]);
    const { boards } = JSON.parse(compiled.read('bench-out/access-a-2l-noplane.json')) as { boards: object[] };
    expect(boards).toMatchObject([
      { board: 'edge', k: 8, noneAtK4: ['J1-a1'], counts: { 'full-width-center': 4 }, restricted: [] },
      { board: 'neck', k: 4, noneAtK4: [] },
    ]);
  });

  it('misses the gate for a terminal without access at both pitches, unless it is in the ledger', () => {
    const missed = access();
    expect(missed.status).toBe(1);
    expect(missed.stdout).toContain('REFINED narrow to k = 8, no access at k = 4: J1-a1\n');
    expect(missed.stdout).toContain('NO ACCESS narrow J1-a1\n');
    expect(missed.stdout).toContain('  none: 1 on 1 boards\n');
    expect(missed.stdout).toContain('bench access: gate MISSED');

    writeLedger([{ board: 'narrow', pad: 'J1-a2', reason: 'another pad' }, { board: 'neck', pad: 'J1-a1', reason: 'another board' }]);
    expect(access().status).toBe(1);

    writeLedger([{ board: 'narrow', pad: 'J1-a1', reason: 'a test' }]);
    const ledgered = access();
    expect(ledgered.status).toBe(0);
    expect(ledgered.stdout).not.toContain('NO ACCESS');
    expect(ledgered.stdout).toContain('  none: 1 on 1 boards\n');
  });

  it('misses the gate when a board fails', () => {
    compiled.write('pcbench/neck/unrouted.dsn', '(pcb');
    const { status, stdout } = access('--set', 'tier-a');
    expect(status).toBe(1);
    expect(stdout).toContain('FAILED neck: ');
    expect(stdout).toContain('access of 4 terminals on 1 boards:');
  });

  it('writes the terminals without full-width access to the summary, the same for any number of jobs', () => {
    access('--jobs', '1', '--out', 'one');
    access('--jobs', '3', '--out', 'many');
    const summary = compiled.read('one/access.json');
    expect(compiled.read('many/access.json')).toBe(summary);
    const { boards, unreachable } = JSON.parse(summary) as { boards: { board: string; k: number; restricted: object[] }[]; unreachable: string[] };
    expect(boards.map(({ board: id, k }) => [id, k])).toEqual([['edge', 4], ['narrow', 8], ['neck', 4]]);
    expect(boards[1]?.restricted).toContainEqual({ pad: 'J1-a1', kind: 'none', width: null });
    expect(boards[2]?.restricted).toEqual(['J1-a1', 'J1-b1', 'J1-b2'].map((pad) => ({ pad, kind: 'necked-center', width: 1996 })));
    expect(unreachable).toEqual(['NO ACCESS narrow J1-a1']);
  });

  it('can be restricted to boards of the set', () => {
    expect(access('--board', 'neck')).toMatchObject({ status: 0, stdout: expect.stringContaining('access of 4 terminals on 1 boards:') });
    expect(access('--set', 'tier-a', '--board', 'narrow')).toMatchObject({ status: 2, stderr: expect.stringContaining('there is no board "narrow" in the set "tier-a"') });
  });
});
