import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Comparison, type Ledger, type LedgerKind, measureThresholds } from '../../src/cli/bench/calibrate.js';
import { type ManifestBoard, readManifest } from '../../src/cli/bench/manifest.js';
import { dsn } from '../model/build/dsn.js';
import { CompiledPackage } from './compile.js';

const board = (id: string, planeCount = 0): ManifestBoard => ({
  id,
  tier: 'A',
  canary: false,
  sha256: `hash of ${id}`,
  dsnLayers: 2,
  planeCount,
  baselineClean: true,
  timeoutSeconds: 60,
  deferred: false,
});

describe('the thresholds', () => {
  /** Boards with a baseline count of 100, of which the first `changed` have our count instead. */
  const measure = (kind: LedgerKind, planeCount: number, changed: number, ours: number, total = 1000) => {
    const boards = Array.from({ length: total }, (_, index) => board(`b${index}`, planeCount));
    const comparisons = boards.map(({ id }, index): Comparison => ({ board: id, kind, ours: index < changed ? ours : 100, baseline: 100, agrees: index >= changed }));
    return measureThresholds(comparisons, boards);
  };
  const missed = (...args: Parameters<typeof measure>): string[] =>
    measure(...args)
      .filter(({ met }) => !met)
      .map(({ line }) => line);

  // The limits of ARCHITECTURE.md §5. Changing one needs the operator.
  it.each<[string, LedgerKind, number, number, number, string]>([
    ['99% of the no-plane boards equal', 'initial-unrouted', 0, 10, 101, 'no-plane boards equal: 989 of 1000 (98.9%), at least 99%; prototype 171 of 172'],
    ['no no-plane board below', 'initial-unrouted', 0, 0, 99, 'no-plane boards below: 1 of 1000 (0.1%), at most 0%; prototype 0'],
    ['80% of the plane boards equal', 'initial-unrouted', 1, 200, 105, 'plane boards equal: 799 of 1000 (79.9%), at least 80%; prototype 80.6%'],
    ['97% of the plane boards within 5%', 'initial-unrouted', 1, 30, 106, 'plane boards within 5%: 969 of 1000 (96.9%), at least 97%; prototype 98.1%'],
    ['9.2% of the plane boards below', 'initial-unrouted', 1, 92, 99, 'plane boards below: 93 of 1000 (9.3%), at most 9.2%; prototype 67 boards'],
    ['89% of the references equal', 'reference-unrouted', 0, 110, 99, 'reference unrouted equal: 889 of 1000 (88.9%), at least 89%; prototype 1,024 of 1,141'],
    ['1% of the references above', 'reference-unrouted', 0, 10, 101, 'reference unrouted above: 11 of 1000 (1.1%), at most 1%; prototype 2 boards'],
  ])('allow %s and no more', (_what, kind, planeCount, allowed, ours, line) => {
    expect(missed(kind, planeCount, allowed, ours)).toEqual([]);
    expect(missed(kind, planeCount, allowed + 1, ours)).toEqual([expect.stringContaining(line)]);
  });

  it('compares the plane limit before rounding the displayed percentage', () => {
    expect(missed('initial-unrouted', 1, 69, 99, 750)).toEqual([]);
    expect(missed('initial-unrouted', 1, 69, 99, 749)).toEqual([expect.stringContaining('plane boards below: 69 of 749 (9.2%), at most 9.2%')]);
  });

  it('do not judge the pre-existing violations', () => {
    expect(missed('pre-existing', 1, 1000, 0)).toEqual([]);
  });
});

describe('the committed ledger', () => {
  const ledger = JSON.parse(readFileSync(new URL('../../bench/calibration-ledger.json', import.meta.url), 'utf8')) as Ledger;

  it('holds each disagreement once, sorted by board and then kind', () => {
    const keys = ledger.entries.map(({ board: id, kind }) => [id, kind] as const);
    const sorted = [...keys].sort(([a, kindA], [b, kindB]) => (a === b ? (kindA < kindB ? -1 : 1) : a < b ? -1 : 1));
    expect(keys).toEqual(sorted);
    expect(new Set(keys.map((key) => key.join(' '))).size).toBe(keys.length);
  });

  it('holds only disagreements on boards of the manifest', () => {
    const ids = new Set(readManifest().boards.map(({ id }) => id));
    for (const { board: id, kind, ours, baseline } of ledger.entries) {
      expect(ids).toContain(id);
      expect(kind === 'pre-existing' ? ours > 0 !== baseline > 0 : ours !== baseline).toBe(true);
    }
  });
});

describe('bench calibrate', { timeout: 30_000 }, () => {
  const PARTS = {
    placement: '(component I (place A 0 0 front 0) (place B 5000 0 front 0))',
    library: '(image I (pin P 1 0 0)) (padstack P (shape (circle F 500)) (attach off))',
    network: '(net N (pins A-1 B-1))',
  };
  /** One missing connection. */
  const OPEN = dsn(PARTS);
  const ROUTED = dsn({ ...PARTS, wiring: '(wire (path F 200 0 0 5000 0) (net N))' });
  /** One missing connection, and a wire of another net across pad B. */
  const SHORTED = dsn({ ...PARTS, wiring: '(wire (path F 200 5000 -2000 5000 2000) (net M))' });

  interface Baseline {
    unrouted: number;
    preExisting: number;
  }
  const BOARDS = ['a', 'b'];
  let compiled: CompiledPackage;

  const writeBaseline = (counts: Readonly<Record<string, Baseline>>): void => {
    const runs = Object.entries(counts).map(([id, { unrouted, preExisting }]) => {
      const before = (incomplete: number): object => ({ before: { board_statistics: { connections: { incomplete_count: incomplete } } } });
      return {
        fixture: { sha256: `hash of ${id}` },
        // On board b the fanout phase did not run. On board a the autorouter sees what the fanout left.
        phases: id === 'b' ? { fanout: {}, autorouter: before(unrouted) } : { fanout: before(unrouted), autorouter: before(99) },
        quality: { pre_existing_violations: preExisting },
      };
    });
    compiled.write('results/baseline.json', JSON.stringify({ version_label: '2.6.0', runs }));
  };
  const writeCatalog = (unconnected: Readonly<Record<string, number>>): void => {
    const boards = BOARDS.map((id) => ({ board_id: id, reference: id in unconnected ? { kicad_drc_breakdown: { unconnected_count: unconnected[id] } } : {} }));
    compiled.write('pcbench/catalog.json', JSON.stringify({ boards }));
  };
  const calibrate = (...args: string[]) => compiled.run(['bench', 'calibrate', '--pcbench-dir', 'pcbench', '--baseline', 'results/baseline.json', ...args]);
  const ledger = (): string => compiled.read('bench/calibration-ledger.json');

  beforeEach(() => {
    compiled = new CompiledPackage();
    compiled.write('bench/pcbench-manifest.json', JSON.stringify({ schemaVersion: 1, baselineVersion: '2.6.0', boards: [board('a'), board('b', 1)] }));
    compiled.write('bench/calibration-ledger.json', '{ "schemaVersion": 1, "entries": [] }');
    for (const id of BOARDS) {
      compiled.write(`pcbench/${id}/unrouted.dsn`, OPEN);
      compiled.write(`pcbench/${id}/reference-routed.dsn`, ROUTED);
    }
    writeCatalog({ a: 0, b: 0 });
    writeBaseline({ a: { unrouted: 1, preExisting: 0 }, b: { unrouted: 1, preExisting: 0 } });
  });

  afterEach(() => {
    compiled.remove();
  });

  it('prints each figure next to that of the prototype', () => {
    const { status, stdout, stderr } = calibrate();
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stdout.split('\n')).toEqual([
      'met initial unrouted, no-plane boards equal: 1 of 1 (100.0%), at least 99%; prototype 171 of 172',
      'met initial unrouted, no-plane boards below: 0 of 1 (0.0%), at most 0%; prototype 0',
      'met initial unrouted, plane boards equal: 1 of 1 (100.0%), at least 80%; prototype 80.6%',
      'met initial unrouted, plane boards within 5%: 1 of 1 (100.0%), at least 97%; prototype 98.1%',
      'met initial unrouted, plane boards below: 0 of 1 (0.0%), at most 9.2%; prototype 67 boards',
      'met reference unrouted equal: 2 of 2 (100.0%), at least 89%; prototype 1,024 of 1,141',
      'met reference unrouted above: 0 of 2 (0.0%), at most 1%; prototype 2 boards',
      'pre-existing violations, zero or non-zero as in the baseline: 2 of 2 (not gated)',
      'ledger: 0 disagreements',
      'bench calibrate: gate met',
      '',
    ]);
  });

  it('misses the gate when a threshold is missed, also if the ledger has the disagreement', () => {
    writeBaseline({ a: { unrouted: 1, preExisting: 0 }, b: { unrouted: 2, preExisting: 0 } });
    calibrate('--write-ledger');
    const { status, stdout } = calibrate();
    expect(status).toBe(1);
    expect(stdout).toContain('MISSED initial unrouted, plane boards below: 1 of 1');
    expect(stdout).not.toContain('NOT IN LEDGER');
    expect(stdout).toContain('bench calibrate: gate MISSED');
  });

  it('accepts a disagreement only if the ledger has it with the same counts', () => {
    compiled.write('pcbench/a/unrouted.dsn', SHORTED);
    const unledgered = calibrate();
    expect(unledgered.status).toBe(1);
    expect(unledgered.stdout).toContain('NOT IN LEDGER a pre-existing: ours 1, baseline 0');

    expect(calibrate('--write-ledger').status).toBe(0);
    expect(JSON.parse(ledger())).toEqual({ schemaVersion: 1, entries: [{ board: 'a', kind: 'pre-existing', ours: 1, baseline: 0 }] });
    expect(calibrate().status).toBe(0);

    compiled.write('bench/calibration-ledger.json', ledger().replace('"ours":1', '"ours":2'));
    const changed = calibrate();
    expect(changed.status).toBe(1);
    expect(changed.stdout).toContain('CHANGED a pre-existing: ours 1, baseline 0, but ours 2, baseline 0 in the ledger');
  });

  it('misses the gate when a ledger entry no longer disagrees', () => {
    compiled.write('bench/calibration-ledger.json', JSON.stringify({ schemaVersion: 1, entries: [{ board: 'b', kind: 'initial-unrouted', ours: 3, baseline: 1 }] }));
    const { status, stdout } = calibrate();
    expect(status).toBe(1);
    expect(stdout).toContain('STALE b initial-unrouted: in the ledger, but no longer disagrees');
  });

  it('counts pre-existing violations as agreeing when both sides have some', () => {
    compiled.write('pcbench/a/unrouted.dsn', SHORTED);
    writeBaseline({ a: { unrouted: 1, preExisting: 5 }, b: { unrouted: 1, preExisting: 0 } });
    expect(calibrate()).toMatchObject({ status: 0, stdout: expect.stringContaining('ledger: 0 disagreements') });
  });

  it('writes the same ledger for any number of jobs, sorted by board and then kind', () => {
    compiled.write('pcbench/a/unrouted.dsn', SHORTED);
    compiled.write('pcbench/b/unrouted.dsn', SHORTED);
    writeBaseline({ a: { unrouted: 4, preExisting: 0 }, b: { unrouted: 4, preExisting: 0 } });
    writeCatalog({ a: 7, b: 7 });
    calibrate('--write-ledger', '--jobs', '1', '--out', 'one');
    const first = ledger();
    calibrate('--write-ledger', '--jobs', '4', '--out', 'many');
    expect(ledger()).toBe(first);
    expect(compiled.read('many/calibrate.json')).toBe(compiled.read('one/calibrate.json'));
    expect((JSON.parse(first) as Ledger).entries.map(({ board: id, kind }) => `${id} ${kind}`)).toEqual([
      'a initial-unrouted',
      'a pre-existing',
      'a reference-unrouted',
      'b initial-unrouted',
      'b pre-existing',
      'b reference-unrouted',
    ]);
  });

  it('reports the agreement of every board in the summary file', () => {
    compiled.write('pcbench/a/unrouted.dsn', SHORTED);
    calibrate();
    const { comparisons } = JSON.parse(compiled.read('bench-out/calibrate.json')) as { comparisons: Comparison[] };
    expect(comparisons.filter(({ kind }) => kind === 'pre-existing')).toEqual([
      { board: 'a', kind: 'pre-existing', ours: 1, baseline: 0, agrees: false },
      { board: 'b', kind: 'pre-existing', ours: 0, baseline: 0, agrees: true },
    ]);
  });

  it('leaves out the reference of a board that KiCad did not check', () => {
    writeCatalog({ a: 0 });
    expect(calibrate()).toMatchObject({ status: 0, stdout: expect.stringContaining('reference unrouted equal: 1 of 1') });
  });

  it.each<[string, () => void, string]>([
    ['does not parse', () => compiled.write('pcbench/b/reference-routed.dsn', '(pcb'), 'FAILED b/reference-routed.dsn: '],
    ['is not in the baseline', () => writeBaseline({ a: { unrouted: 1, preExisting: 0 } }), 'FAILED b: the baseline has no result'],
  ])('misses the gate and keeps the ledger when a board %s', (_case, change, message) => {
    change();
    const before = ledger();
    const { status, stdout } = calibrate('--write-ledger');
    expect(status).toBe(1);
    expect(stdout).toContain(message);
    expect(ledger()).toBe(before);
  });

  it('is always of all boards', () => {
    for (const flag of [['--set', 'parity'], ['--board', 'a']]) expect(calibrate(...flag)).toMatchObject({ status: 2, stderr: expect.stringContaining('do not apply') });
  });
});
