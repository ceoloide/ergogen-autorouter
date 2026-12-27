import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ManifestBoard } from '../../src/cli/bench/manifest.js';
import type { ParityLedger } from '../../src/cli/bench/route.js';
import { autoroute, verifySes } from '../../src/index.js';
import { readFixture } from '../helpers/fixtures.js';
import { CompiledPackage } from './compile.js';

it('the committed ledger is empty: each entry needs the operator', () => {
  const ledger = JSON.parse(readFileSync(new URL('../../bench/parity-ledger.json', import.meta.url), 'utf8')) as ParityLedger;
  expect(ledger).toEqual({ schemaVersion: 1, entries: [] });
});

/**
 * Stands in for `autoroute` in the child processes. It appends the options of each call to `calls.txt`, and does
 * what the variable FAULT says.
 */
const FAULTY_AUTOROUTE = `
import { appendFileSync, writeFileSync } from 'node:fs';
import { autoroute as original } from './original.js';
export async function autoroute(dsn, options) {
  appendFileSync('calls.txt', JSON.stringify(options) + '\\n');
  const result = await original(dsn, process.env.FAULT === 'no-minimums' ? { ...options, minimums: {} } : options);
  switch (process.env.FAULT) {
    case 'hang': for (;;);
    case 'short': return { ...result, ses: result.ses.replace(/\\(net A/, '(net A (wire (path F.Cu 2000 50000 -10000 50000 -90000))') };
    case 'diagnostic': return { ...result, diagnostics: [{ severity: 'warning', code: 'internal-legality', message: 'a test' }] };
    case 'difference':
      try { writeFileSync('first', '', { flag: 'wx' }); } catch { return { ...result, ses: result.ses + '\\n' }; }
  }
  return result;
}`;

describe('bench route', { timeout: 60_000 }, () => {
  const CROSSING = readFixture('router/search/crossing.dsn');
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
  const writeManifest = (boards: readonly ManifestBoard[]): void =>
    void compiled.write('bench/pcbench-manifest.json', JSON.stringify({ schemaVersion: 1, baselineVersion: '2.6.0', boards }));
  const writeLedger = (entries: ParityLedger['entries']): void => void compiled.write('bench/parity-ledger.json', JSON.stringify({ schemaVersion: 1, entries }));

  let compiled: CompiledPackage;
  const bench = (args: readonly string[], fault = '') => compiled.run(['bench', 'route', ...args], { FAULT: fault });
  const pcbench = (args: readonly string[] = [], fault?: string) => bench(['--pcbench-dir', 'pcbench', '--set', 'a-2l-noplane', ...args], fault);
  const ergogen = (...args: string[]) => bench(['--ergogen-bench-dir', 'ergogen', ...args]);
  const summary = (name: string): { boards: Record<string, unknown>[] } => JSON.parse(compiled.read(`bench-out/${name}.json`)) as { boards: Record<string, unknown>[] };
  const calls = (): unknown[] =>
    compiled
      .read('calls.txt')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);

  /** Of the three boards of the set, only `narrow` has a connection that cannot be routed. */
  beforeEach(() => {
    compiled = new CompiledPackage();
    compiled.write('dist/original.js', compiled.read('dist/autoroute.js'));
    compiled.write('dist/autoroute.js', FAULTY_AUTOROUTE);
    writeManifest([board('crossing', 'A'), board('detour', 'A'), board('narrow', 'A'), board('other', 'B')]);
    writeLedger([]);
    for (const [id, name] of [['crossing', 'search/crossing'], ['detour', 'route/detour'], ['narrow', 'access/too-narrow'], ['other', 'search/crossing']]) {
      compiled.write(`pcbench/${id}/unrouted.dsn`, readFixture(`router/${name}.dsn`));
    }
    const entries = [['ceoloide_corney_island_wired', 'required-goal'], ['ceoloide_mr_useful', 'corpus-harvest']].map(([board_id, priority]) => ({ board_id, priority }));
    compiled.write('ergogen/boards/catalog.json', JSON.stringify({ boards: entries }));
    compiled.write(
      'ergogen/boards/groups.json',
      JSON.stringify({ schema_version: 1, groups: { smoke: { title: 'Smoke', category: 'cadence', boards: ['ceoloide_mr_useful'] } } }),
    );
    compiled.write(
      'ergogen/boards/ceoloide_corney_island_wired/board.json',
      JSON.stringify({ rule_profile: { edge_clearance_um: 200, hole_clearance_um: 200 }, files: { unrouted_dsn: 'custom.dsn' } }),
    );
    compiled.write('ergogen/boards/ceoloide_mr_useful/board.json', '{}');
    compiled.write('ergogen/boards/ceoloide_corney_island_wired/custom.dsn', CROSSING);
    compiled.write('ergogen/boards/ceoloide_mr_useful/unrouted.dsn', CROSSING);
  });

  afterEach(() => {
    compiled.remove();
  });

  it('misses the gate if a board of the set is not clean', () => {
    const { status, stdout, stderr } = pcbench();
    expect({ status, stderr }).toEqual({ status: 1, stderr: '' });
    expect(stdout.split('\n')).toEqual([
      'NOT CLEAN narrow: partial, 1 unrouted',
      'clean: 2 of 3 boards (66.7%), 1 needed, 0 excused by the ledger',
      'router-introduced violations: 0, internal-legality diagnostics: 0, boards that differ between runs: 0 (1 runs each)',
      'bench route: gate MISSED',
      '',
    ]);
  });

  it('writes the SES of each board, and a summary to compare it with', async () => {
    pcbench();
    const { ses } = await autoroute(CROSSING);
    expect(compiled.read('bench-out/route/crossing.ses')).toBe(ses);
    expect(verifySes(CROSSING, ses).unrouted).toBe(0);
    expect(summary('route-a-2l-noplane').boards).toMatchObject([
      { board: 'crossing', status: 'complete', clean: true, seconds: expect.any(Number), unrouted: 0, sha256: createHash('sha256').update(ses).digest('hex') },
      { board: 'detour', status: 'complete', clean: true, unrouted: 0 },
      { board: 'narrow', status: 'partial', clean: false, unrouted: 1, sha256: expect.stringMatching(/^[\da-f]{64}$/) },
    ]);
  });

  it('sets no limit for the router, and takes the rules from the flags', () => {
    pcbench(['--board', 'crossing']);
    pcbench(['--board', 'crossing', '--edge-clearance', '300', '--hole-clearance', '250.5']);
    expect(calls()).toEqual([{}, { edgeClearance: 300, holeClearance: 250.5 }]);
  });

  it.each([
    [['--min-clean', '0.66'], 0],
    [['--min-clean', '0.67'], 1],
    [['--min-clean', '0'], 0],
    [['--report-only'], 0],
  ])('gates the fraction of clean boards with %s', (flags, status) => {
    expect(pcbench(flags).status).toBe(status);
  });

  it('excuses a board in the ledger, but not with --report-only', () => {
    writeLedger([{ board: 'crossing', reason: 'another board', approvedBy: 'a test' }]);
    expect(pcbench().status).toBe(1);
    writeLedger([{ board: 'narrow', reason: 'a test', approvedBy: 'a test' }]);
    const { status, stdout } = pcbench();
    expect(status).toBe(0);
    expect(stdout).toContain('LEDGERED narrow: partial, 1 unrouted\n');
    expect(stdout).toContain('clean: 2 of 3 boards (66.7%), 1 needed, 1 excused by the ledger\n');
    expect(pcbench(['--report-only']).stdout).toContain('NOT CLEAN narrow: partial, 1 unrouted\n');
  });

  it.each([
    ['short', 'ILLEGAL crossing: 8 router-introduced violations\n'],
    ['diagnostic', 'ILLEGAL crossing: a test\n'],
    ['difference', 'DIFFERS crossing: not every run wrote the same SES\n'],
  ])('misses the gate at any setting for a %s', (fault, line) => {
    writeLedger([{ board: 'crossing', reason: 'a test', approvedBy: 'a test' }]);
    const args = ['--board', 'crossing', '--repeat', '2'];
    expect(pcbench(args).status).toBe(0);
    for (const relaxed of [[], ['--min-clean', '0'], ['--report-only']]) {
      rmSync(join(compiled.root, 'first'), { force: true });
      const { status, stdout } = pcbench([...args, ...relaxed], fault);
      expect(status).toBe(1);
      expect(stdout).toContain(line);
      expect(stdout).toContain('clean: 0 of 1 boards');
    }
  });

  it('ends a board at its time budget, and does not leave the SES of an earlier run', () => {
    writeManifest([{ ...board('crossing', 'A'), timeoutSeconds: 2 }]);
    expect(pcbench().status).toBe(0);
    const { status, stdout } = pcbench([], 'hang');
    expect(status).toBe(1);
    expect(stdout).toContain('NOT CLEAN crossing: no result after 2 s\n');
    expect(() => compiled.read('bench-out/route/crossing.ses')).toThrow('ENOENT');
    expect(summary('route-a-2l-noplane').boards).toMatchObject([{ status: 'timeout', clean: false, unrouted: null, sha256: null }]);
  });

  it('counts a board that fails as not clean', () => {
    compiled.write('pcbench/detour/unrouted.dsn', '(pcb');
    const { status, stdout } = pcbench(['--board', 'detour']);
    expect(status).toBe(1);
    expect(stdout).toContain('NOT CLEAN detour: ');
    expect(summary('route-a-2l-noplane').boards).toMatchObject([{ status: 'crash' }]);
  });

  it('routes the ergogen-bench boards of a priority or group with the rule profile of each', () => {
    expect(ergogen('--ergogen-set', 'required').status).toBe(0);
    expect(summary('route').boards).toMatchObject([{ board: 'ceoloide_corney_island_wired', clean: true }]);
    expect(ergogen('--ergogen-set', 'smoke').status).toBe(0);
    expect(summary('route').boards).toMatchObject([{ board: 'ceoloide_mr_useful', clean: true }]);
    ergogen('--ergogen-set', 'all');
    expect(summary('route').boards).toMatchObject([{ board: 'ceoloide_corney_island_wired' }, { board: 'ceoloide_mr_useful' }]);
    expect(calls().slice(0, 2)).toEqual([{ edgeClearance: 200, holeClearance: 200, minimums: { width: 200 } }, { minimums: { width: 200 } }]);
  });

  it('routes single ergogen-bench boards, with a flag in place of the rule profile', () => {
    expect(ergogen('--board', 'ceoloide_corney_island_wired', '--edge-clearance', '300').status).toBe(0);
    expect(calls()).toEqual([{ edgeClearance: 300, holeClearance: 200, minimums: { width: 200 } }]);
  });

  describe('with a .kicad_dru', () => {
    const WIRED = 'ergogen/boards/ceoloide_corney_island_wired';
    const dru = (...constraints: string[]): string => `(version 1)\n${constraints.map((text, k) => `(rule r${k} (constraint ${text}))`).join('\n')}\n`;
    const declare = (rules: string): void =>
      void compiled.write(`${WIRED}/board.json`, JSON.stringify({ rule_profile: { edge_clearance_um: 200, hole_clearance_um: 200 }, files: { unrouted_dsn: 'custom.dsn', rules } }));

    it('layers the default minimum, the rule profile, the .kicad_dru and the flags, for the router and the check', () => {
      compiled.write(`${WIRED}/board.kicad_dru`, dru('edge_clearance (min 0.25mm)', 'hole_clearance (min 0.35mm)', 'via_diameter (min 0.7mm)'));
      expect(ergogen('--board', 'ceoloide_corney_island_wired', '--edge-clearance', '300').status).toBe(0);
      expect(calls()).toEqual([{ edgeClearance: 300, holeClearance: 350, minimums: { width: 200, viaDiameter: 700 } }]);
    });

    it('lets the .kicad_dru replace the default minimum width', () => {
      compiled.write(`${WIRED}/board.kicad_dru`, dru('track_width (min 0.127mm)'));
      expect(ergogen('--board', 'ceoloide_corney_island_wired').status).toBe(0);
      expect(calls()).toEqual([{ edgeClearance: 200, holeClearance: 200, minimums: { width: 127 } }]);
    });

    it('reads the file that board.json declares, and no project file or rules.json', () => {
      declare('custom.kicad_dru');
      compiled.write(`${WIRED}/board.kicad_dru`, dru('track_width (min 0.9mm)'));
      compiled.write(`${WIRED}/custom.kicad_dru`, dru('track_width (min 0.25mm)'));
      compiled.write(`${WIRED}/unrouted.kicad_pro`, '{');
      compiled.write(`${WIRED}/rules.json`, '{');
      expect(ergogen('--board', 'ceoloide_corney_island_wired').status).toBe(0);
      expect(calls()).toEqual([{ edgeClearance: 200, holeClearance: 200, minimums: { width: 250 } }]);
    });

    it('verifies the SES under the same rules', () => {
      // The stand-in routes with the width of the DSN, so only the check can find the wires too narrow.
      compiled.write(`${WIRED}/board.kicad_dru`, dru('track_width (min 0.4mm)'));
      const { status, stdout } = bench(['--ergogen-bench-dir', 'ergogen', '--board', 'ceoloide_corney_island_wired'], 'no-minimums');
      expect(status).toBe(1);
      expect(stdout).toMatch(/ILLEGAL ceoloide_corney_island_wired: \d+ router-introduced violations/);
    });

    it('fails a board whose .kicad_dru is declared but missing, or cannot be parsed', () => {
      declare('custom.kicad_dru');
      expect(ergogen('--board', 'ceoloide_corney_island_wired').stdout).toContain('NOT CLEAN ceoloide_corney_island_wired: ENOENT');
      compiled.write(`${WIRED}/custom.kicad_dru`, '(version 1)\n(rule r');
      const { status, stdout } = ergogen('--board', 'ceoloide_corney_island_wired');
      expect(status).toBe(1);
      expect(stdout).toContain('NOT CLEAN ceoloide_corney_island_wired: custom.kicad_dru: ');
      expect(() => compiled.read('calls.txt')).toThrow('ENOENT');
    });
  });

  it.each([
    ['no boards', [], 'route needs one of --set, --ergogen-set and --board'],
    ['a set and single boards of ergogen-bench', ['--ergogen-set', 'all', '--board', 'ceoloide_corney_island_wired'], 'route needs one of --set, --ergogen-set and --board'],
    ['sets of both corpora', ['--set', 'tier-a', '--ergogen-set', 'all'], 'only one can be given'],
    ['an unknown ergogen-bench set', ['--ergogen-set', 'some'], 'there is no ergogen-bench set "some"'],
    ['an unknown ergogen-bench board', ['--board', 'crossing'], 'there is no board "crossing" in ergogen-bench'],
    ['a board outside the set', ['--set', 'tier-a', '--board', 'other'], 'there is no board "other" in the set "tier-a"'],
    ['no run', ['--ergogen-set', 'all', '--repeat', '0'], '--repeat must be at least 1'],
    ['a fraction above 1', ['--ergogen-set', 'all', '--min-clean', '60'], '--min-clean must be from 0 to 1'],
    ['a fraction above 1 that --report-only would not use', ['--ergogen-set', 'all', '--min-clean', '60', '--report-only'], '--min-clean must be from 0 to 1'],
  ])('exits with 2 for %s', (_case, args, message) => {
    const { status, stderr } = bench(['--pcbench-dir', 'pcbench', '--ergogen-bench-dir', 'ergogen', ...args]);
    expect(status).toBe(2);
    expect(stderr).toContain(message);
  });

  it.each([['', []], [' with --report-only', ['--report-only']]])('exits with 2 if the selection has no board%s', (_case, flags) => {
    compiled.write('ergogen/boards/catalog.json', JSON.stringify({ boards: [{ board_id: 'ceoloide_corney_island_wired', priority: 'another' }] }));
    writeManifest([board('other', 'B')]);
    for (const { status, stdout, stderr } of [ergogen('--ergogen-set', 'required', ...flags), pcbench(flags)]) {
      expect([status, stdout]).toEqual([2, '']);
      expect(stderr).toContain('no board is selected');
    }
  });
});
