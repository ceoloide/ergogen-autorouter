import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type SetName, readManifest, selectSet } from '../../src/cli/bench/manifest.js';
import { dsn } from '../model/build/dsn.js';
import { CompiledPackage } from './compile.js';

describe('the committed manifest', () => {
  const manifest = readManifest();

  it.each<[SetName, number]>([
    ['all', 1142],
    ['deferred', 76],
    ['in-scope', 1066],
    ['parity', 996],
    ['tier-a', 598],
    ['tier-b', 281],
    ['tier-c', 87],
    ['tier-d', 30],
    ['beat', 70],
    ['canary', 86],
    ['a-2l-noplane', 117],
    ['bc-2l-noplane', 47],
  ])('has the set %s with %i boards', (set, size) => {
    expect(selectSet(manifest, set)).toHaveLength(size);
  });

  it('holds each board once, sorted by id', () => {
    const ids = manifest.boards.map(({ id }) => id);
    expect(ids).toEqual([...new Set(ids)].sort());
  });

  it('holds nothing but ids, tiers, hashes, counts and flags', () => {
    for (const board of manifest.boards) {
      expect(board).toEqual({
        id: expect.any(String),
        tier: expect.stringMatching(/^[ABCDS]$/),
        canary: expect.any(Boolean),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        dsnLayers: expect.any(Number),
        planeCount: expect.any(Number),
        baselineClean: expect.any(Boolean),
        timeoutSeconds: expect.any(Number),
        deferred: expect.any(Boolean),
      });
    }
  });
});

describe('bench manifest', { timeout: 30_000 }, () => {
  const PLANE = '(plane GND (polygon F 0 0 0 100 0 100 100))';
  const SIX_LAYERS = ['F', 'B', 'L3', 'L4', 'L5', 'L6'].map((name) => `(layer ${name} (type signal))`).join(' ');
  const BOARDS = [
    { id: 'zebra', tier: 'A', tags: ['tier-a', 'tier-t'], budget: '00:10:00', text: dsn(), unrouted: 0, introduced: 0 },
    { id: 'Beta', tier: 'B', tags: ['canary'], budget: '00:25:00', text: dsn({ structure: PLANE }), unrouted: 1, introduced: 0 },
    { id: 'alpha', tier: 'D', tags: [], budget: '01:30:00', text: dsn({ layers: SIX_LAYERS }), unrouted: 0, introduced: 2 },
    { id: 'stress', tier: 'S', tags: [], budget: '06:00:00', text: dsn({ units: '(resolution um 10)(unit um)' }), unrouted: 0, introduced: 0 },
  ];
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
  let compiled: CompiledPackage;

  const writeCatalog = (boards = BOARDS): void => {
    const entries = boards.map(({ id, tier, tags, budget }) => ({ board_id: id, tier, tags, timeout_budget: budget }));
    compiled.write('pcbench/catalog.json', JSON.stringify({ boards: entries }));
  };
  const writeBaseline = (boards = BOARDS): void => {
    const runs = boards.map(({ text, unrouted, introduced }) => ({
      fixture: { sha256: sha256(text) },
      // Violations that the input already has do not count.
      quality: { unrouted_connections: unrouted, router_introduced_violations: introduced, clearance_violations: 7 },
    }));
    compiled.write('results/baseline.json', JSON.stringify({ version_label: '2.6.0', runs }));
  };
  const manifest = (...args: string[]) => compiled.run(['bench', 'manifest', '--pcbench-dir', 'pcbench', '--baseline', 'results/baseline.json', ...args]);

  beforeEach(() => {
    compiled = new CompiledPackage();
    writeCatalog();
    writeBaseline();
    for (const { id, text } of BOARDS) compiled.write(`pcbench/${id}/unrouted.dsn`, text);
  });

  afterEach(() => {
    compiled.remove();
  });

  it('classifies the boards from the catalog, the DSN and the baseline', () => {
    expect(manifest()).toMatchObject({ status: 0, stderr: '' });
    const hashOf = (id: string): string => sha256(BOARDS.find((board) => board.id === id)?.text ?? '');
    expect(JSON.parse(compiled.read('bench/pcbench-manifest.json'))).toEqual({
      schemaVersion: 1,
      baselineVersion: '2.6.0',
      boards: [
        { id: 'Beta', tier: 'B', canary: false, sha256: hashOf('Beta'), dsnLayers: 2, planeCount: 1, baselineClean: false, timeoutSeconds: 1500, deferred: false },
        { id: 'alpha', tier: 'D', canary: false, sha256: hashOf('alpha'), dsnLayers: 6, planeCount: 0, baselineClean: false, timeoutSeconds: 5400, deferred: true },
        { id: 'stress', tier: 'S', canary: false, sha256: hashOf('stress'), dsnLayers: 2, planeCount: 0, baselineClean: true, timeoutSeconds: 21600, deferred: true },
        { id: 'zebra', tier: 'A', canary: true, sha256: hashOf('zebra'), dsnLayers: 2, planeCount: 0, baselineClean: true, timeoutSeconds: 600, deferred: false },
      ],
    });
    expect(JSON.parse(compiled.read('bench-out/manifest.json'))).toMatchObject({ gateMet: true, sets: { all: 4, parity: 1, beat: 1, deferred: 2, canary: 1 } });
  });

  it('passes the check of an unchanged corpus and leaves the manifest as it is', () => {
    manifest();
    const before = compiled.read('bench/pcbench-manifest.json');
    expect(manifest('--check')).toMatchObject({ status: 0, stdout: expect.stringContaining('gate met') });
    expect(compiled.read('bench/pcbench-manifest.json')).toBe(before);
  });

  it.each<[string, () => void, string]>([
    ['a fixture hash', () => compiled.write('pcbench/zebra/unrouted.dsn', `${dsn()}\n`), 'zebra: the baseline has no result'],
    [
      'a fixture hash that the baseline knows',
      () => {
        const changed = BOARDS.map((board) => (board.id === 'zebra' ? { ...board, text: `${board.text}\n` } : board));
        compiled.write('pcbench/zebra/unrouted.dsn', `${dsn()}\n`);
        writeBaseline(changed);
      },
      'zebra: sha256 is',
    ],
    ['a tier', () => writeCatalog(BOARDS.map((board) => (board.id === 'zebra' ? { ...board, tier: 'C' } : board))), 'zebra: tier is C, but A in the manifest'],
    ['a baseline result', () => writeBaseline(BOARDS.map((board) => ({ ...board, unrouted: 0 }))), 'Beta: baselineClean is true, but false in the manifest'],
    ['a board that is gone', () => writeCatalog(BOARDS.slice(1)), 'zebra: in the manifest, but not in the corpus'],
  ])('fails the check after a change of %s', (_what, change, message) => {
    manifest();
    const before = compiled.read('bench/pcbench-manifest.json');
    change();
    const { status, stdout } = manifest('--check');
    expect(status).toBe(1);
    expect(stdout).toContain(message);
    expect(stdout).toContain('gate MISSED');
    expect(compiled.read('bench/pcbench-manifest.json')).toBe(before);
  });

  it('fails the check for a board that is not in the manifest', () => {
    writeCatalog(BOARDS.slice(1));
    manifest();
    writeCatalog();
    expect(manifest('--check')).toMatchObject({ status: 1, stdout: expect.stringContaining('zebra: not in the manifest') });
  });

  it('does not write a manifest in which a board is missing', () => {
    compiled.write('pcbench/zebra/unrouted.dsn', '(pcb');
    expect(manifest().status).toBe(1);
    expect(() => compiled.read('bench/pcbench-manifest.json')).toThrow('ENOENT');
  });

  it('takes the corpus locations from the environment, and needs them', () => {
    const env = { PCBENCH_DIR: 'pcbench', PCBENCH_BASELINE_JSON: 'results/baseline.json' };
    expect(compiled.run(['bench', 'manifest'], env).status).toBe(0);
    const { status, stderr } = compiled.run(['bench', 'manifest'], { PCBENCH_DIR: 'pcbench' });
    expect(status).toBe(2);
    expect(stderr).toContain('--baseline or PCBENCH_BASELINE_JSON is needed');
  });

  it.each([
    ['--set', 'parity'],
    ['--board', 'zebra'],
  ])('rejects %s, because a partial manifest would lose boards', (...args) => {
    expect(manifest(...args)).toMatchObject({ status: 2, stdout: '' });
  });
});
