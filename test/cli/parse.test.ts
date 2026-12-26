import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ManifestBoard } from '../../src/cli/bench/manifest.js';
import { dsn } from '../model/build/dsn.js';
import { CompiledPackage } from './compile.js';

const PARTS = {
  placement: '(component I (place A 0 0 front 0) (place B 5000 0 front 0))',
  library: '(image I (pin P 1 0 0)) (padstack P (shape (circle F 500)) (attach off))',
};
const GOOD = dsn({ ...PARTS, network: '(net N (pins A-1 B-1))' });
/** Pad B has no net but lies on a wire of net N, which is one `netless-pad-adopted`. */
const NORMALISED = dsn({ ...PARTS, network: '(net N (pins A-1))', wiring: '(wire (path F 200 0 0 5000 0) (net N))' });
const UNRESOLVED = dsn({ ...PARTS, network: '(net N (pins A-1 B-2))' });
/** With `'` as the quote, a net name may hold a `"`, which `writeDsn` cannot write. */
const UNWRITABLE = dsn({ ...PARTS, units: "(parser (string_quote ')) (resolution um 10) (unit um)", network: '(net N"1 (pins A-1 B-1))' });
const wired = (count: number): string => dsn({ network: '(net N)', wiring: '(wire (path F 250.04 0 0 5000 0) (net N) (type route))\n'.repeat(count) });

const board = (id: string, changes: Partial<ManifestBoard> = {}): ManifestBoard => ({
  id,
  tier: 'A',
  canary: false,
  sha256: '',
  dsnLayers: 2,
  planeCount: 0,
  baselineClean: true,
  timeoutSeconds: 60,
  deferred: false,
  ...changes,
});

let compiled: CompiledPackage;

beforeEach(() => {
  compiled = new CompiledPackage();
  const boards = [board('a'), board('b', { tier: 'B' }), board('stress', { tier: 'S', deferred: true })];
  compiled.write('bench/pcbench-manifest.json', JSON.stringify({ schemaVersion: 1, baselineVersion: '2.6.0', boards }));
  for (const { id } of boards) {
    compiled.write(`pcbench/${id}/unrouted.dsn`, GOOD);
    compiled.write(`pcbench/${id}/reference-routed.dsn`, GOOD);
  }
  for (const id of ['b', 'stress']) compiled.write(`pcbench/${id}/unrouted.dsn`, NORMALISED);
  const ergogen = { ceoloide_corney_island_wired: wired(204), ceoloide_corney_island_wireless: wired(211), other: GOOD };
  compiled.write('ergogen/boards/catalog.json', JSON.stringify({ boards: Object.keys(ergogen).map((id) => ({ board_id: id })) }));
  for (const [id, text] of Object.entries(ergogen)) compiled.write(`ergogen/boards/${id}/unrouted.dsn`, text);
});

afterEach(() => {
  compiled.remove();
});

const parse = (...args: string[]) => compiled.run(['bench', 'parse', '--pcbench-dir', 'pcbench', '--ergogen-bench-dir', 'ergogen', ...args]);

describe('bench parse', { timeout: 30_000 }, () => {
  it('builds every DSN of both corpora and reports the counts', () => {
    const { status, stdout, stderr } = parse();
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stdout.split('\n')).toEqual([
      'unrouted.dsn: 6 of 6 build a board without errors',
      'reference-routed.dsn: 3 of 3 build a board without errors',
      'write then reparse: 9 of 9 DSNs give back the same document',
      'pin references: 12 resolved, 0 unresolved',
      'ceoloide_corney_island_wired: the SES echoes 204 protected wires, expected 204',
      'ceoloide_corney_island_wireless: the SES echoes 211 protected wires, expected 211',
      'normalisations on 2 unrouted parity boards:',
      '  netless-pad-adopted: 1 on 1 boards (§3.2: 169 on 19 boards)',
      '  hole-exempt: 0 on 0 boards (§3.2: 63 on 10 boards)',
      '  cutout-exempt: 0 on 0 boards (§3.2: on 3 boards)',
      '  rule-area-not-enforced: 0 on 0 boards (§3.2: 8 on 6 boards)',
      '  outline-not-enforced: 0 on 0 boards (§3.2: 2 on 2 boards)',
      'bench parse: gate met',
      '',
    ]);
  });

  it('writes the same summary for any number of jobs', () => {
    compiled.write('pcbench/a/unrouted.dsn', UNRESOLVED);
    const one = parse('--jobs', '1', '--out', 'one');
    const many = parse('--jobs', '5', '--out', 'many');
    expect(one).toEqual(many);
    expect(compiled.read('one/parse.json')).toBe(compiled.read('many/parse.json'));
  });

  it.each<[string, () => void, string]>([
    ['a pin reference does not resolve', () => compiled.write('pcbench/a/unrouted.dsn', UNRESOLVED), 'FAILED a/unrouted.dsn: pin-ref-unresolved'],
    ['a DSN does not parse', () => compiled.write('pcbench/b/reference-routed.dsn', '(pcb'), 'FAILED b/reference-routed.dsn: '],
    [
      'writeDsn cannot write a DSN',
      () => compiled.write('pcbench/a/unrouted.dsn', UNWRITABLE),
      'ROUND TRIP FAILED a/unrouted.dsn: the name "N\\"1" cannot be written to a DSN file',
    ],
    ['an echoed wire is missing', () => compiled.write('ergogen/boards/ceoloide_corney_island_wired/unrouted.dsn', wired(203)), 'echoes 203 protected wires, expected 204'],
    ['a required board is not in the catalog', () => compiled.write('ergogen/boards/catalog.json', '{"boards":[]}'), 'ceoloide_corney_island_wired: the SES echoes 0 protected wires'],
    ['a DSN is missing', () => compiled.write('ergogen/boards/catalog.json', '{"boards":[{"board_id":"gone"}]}'), 'FAILED gone/unrouted.dsn: ENOENT'],
  ])('misses the gate when %s', (_case, change, message) => {
    change();
    const { status, stdout } = parse();
    expect(status).toBe(1);
    expect(stdout).toContain(message);
    expect(stdout).toContain('bench parse: gate MISSED');
    expect(JSON.parse(compiled.read('bench-out/parse.json'))).toMatchObject({ gateMet: false });
  });

  it('restricts the run to a set or to single boards', () => {
    expect(parse('--set', 'tier-a').stdout).toContain('unrouted.dsn: 1 of 1 build');
    expect(JSON.parse(compiled.read('bench-out/parse-tier-a.json'))).toMatchObject({ boards: [{ board: 'a' }, { board: 'a' }] });
    const { status, stdout } = parse('--board', 'ceoloide_corney_island_wired', '--board', 'b');
    expect(status).toBe(0);
    expect(stdout).toContain('unrouted.dsn: 2 of 2 build');
    expect(stdout).not.toContain('ceoloide_corney_island_wireless');
  });

  it.each([
    ['an unknown bench command', ['bench', 'route-all']],
    ['no bench command', ['bench']],
    ['a missing directory', ['bench', 'parse', '--pcbench-dir', 'pcbench']],
    ['an unknown set', ['bench', 'parse', '--set', 'tier-x']],
    ['an unknown board', ['bench', 'parse', '--pcbench-dir', 'pcbench', '--ergogen-bench-dir', 'ergogen', '--board', 'nope']],
    ['a board outside the set', ['bench', 'parse', '--pcbench-dir', 'pcbench', '--ergogen-bench-dir', 'ergogen', '--set', 'tier-a', '--board', 'b']],
    ['a bad number of jobs', ['bench', 'parse', '--jobs', '0']],
    ['a positional', ['bench', 'parse', 'pcbench']],
  ])('exits with 2 for %s', (_case, args) => {
    const { status, stdout, stderr } = compiled.run(args);
    expect({ status, stdout }).toEqual({ status: 2, stdout: '' });
    expect(stderr).toContain('usage:');
  });
});
