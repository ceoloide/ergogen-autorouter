import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../args.js';
import { type BenchArgs, type BenchCommand, corpusPath } from './command.js';
import { openCorpusFile } from './corpus.js';
import type { CalibrateResult } from './jobs/calibrate.js';
import { listAt, numberAt, objectAt, stringAt } from './json.js';
import { type ManifestBoard, readManifest } from './manifest.js';
import { type BoardJob, runJobs } from './runner.js';

export type LedgerKind = 'initial-unrouted' | 'reference-unrouted' | 'pre-existing';

export interface LedgerEntry {
  readonly board: string;
  readonly kind: LedgerKind;
  readonly ours: number;
  readonly baseline: number;
}

export interface Ledger {
  readonly schemaVersion: 1;
  /** Sorted by board, then kind. */
  readonly entries: readonly LedgerEntry[];
}

/** One comparison of the verifier with the baseline. */
export interface Comparison extends LedgerEntry {
  readonly agrees: boolean;
}

/** A limit of the M0 exit criteria (ARCHITECTURE.md §5). Changing one needs the operator. */
interface Threshold {
  readonly what: string;
  readonly of: (comparison: Comparison, board: ManifestBoard) => boolean;
  readonly counts: (comparison: Comparison) => boolean;
  readonly limit: { readonly atLeast: number } | { readonly atMost: number };
  /** What the prototype measured. */
  readonly prototype: string;
}

const isEqual = ({ ours, baseline }: Comparison): boolean => ours === baseline;
const isBelow = ({ ours, baseline }: Comparison): boolean => ours < baseline;
const isAbove = ({ ours, baseline }: Comparison): boolean => ours > baseline;
const isWithin5Percent = ({ ours, baseline }: Comparison): boolean => Math.abs(ours - baseline) * 100 <= 5 * baseline;

const noPlane = ({ kind }: Comparison, { planeCount }: ManifestBoard): boolean => kind === 'initial-unrouted' && planeCount === 0;
const plane = ({ kind }: Comparison, { planeCount }: ManifestBoard): boolean => kind === 'initial-unrouted' && planeCount > 0;
const reference = ({ kind }: Comparison): boolean => kind === 'reference-unrouted';

const THRESHOLDS: readonly Threshold[] = [
  { what: 'initial unrouted, no-plane boards equal', of: noPlane, counts: isEqual, limit: { atLeast: 99 }, prototype: '171 of 172' },
  { what: 'initial unrouted, no-plane boards below', of: noPlane, counts: isBelow, limit: { atMost: 0 }, prototype: '0' },
  { what: 'initial unrouted, plane boards equal', of: plane, counts: isEqual, limit: { atLeast: 80 }, prototype: '80.6%' },
  { what: 'initial unrouted, plane boards within 5%', of: plane, counts: isWithin5Percent, limit: { atLeast: 97 }, prototype: '98.1%' },
  { what: 'initial unrouted, plane boards below', of: plane, counts: isBelow, limit: { atMost: 9.2 }, prototype: '67 boards' },
  { what: 'reference unrouted equal', of: reference, counts: isEqual, limit: { atLeast: 89 }, prototype: '1,024 of 1,141' },
  { what: 'reference unrouted above', of: reference, counts: isAbove, limit: { atMost: 1 }, prototype: '2 boards' },
];

const LEDGER_FILE = fileURLToPath(new URL('../../../bench/calibration-ledger.json', import.meta.url));

/** Compares the verifier with the baseline on every PCBench board. */
export const calibrateCommand: BenchCommand = {
  flags: { 'write-ledger': { type: 'boolean' } },
  run: async (args) => {
    if (args.set !== undefined || args.boards.length > 0) throw new UsageError('the calibration is always of all boards: --set and --board do not apply');
    const { boards } = readManifest();
    const { comparisons, failures } = await compare(args, boards);

    const thresholds = measureThresholds(comparisons, boards);
    const ledger = comparisons.filter(({ agrees }) => !agrees).map(({ board, kind, ours, baseline }): LedgerEntry => ({ board, kind, ours, baseline }));
    const problems = [...failures, ...(failures.length > 0 ? [] : reconcile(args, ledger))];

    const preExisting = comparisons.filter(({ kind }) => kind === 'pre-existing');
    const agreeing = preExisting.filter(({ agrees }) => agrees).length;
    const lines = [
      ...thresholds.map(({ line }) => line),
      `pre-existing violations, zero or non-zero as in the baseline: ${agreeing} of ${preExisting.length} (not gated)`,
      `ledger: ${ledger.length} disagreements`,
    ];
    return {
      gateMet: problems.length === 0 && thresholds.every(({ met }) => met),
      lines: [...problems, ...lines],
      summary: { problems, figures: lines, comparisons },
    };
  },
};

/** Runs the verifier on both DSNs of each board. The comparisons are sorted by board, then kind. */
async function compare(args: BenchArgs, boards: readonly ManifestBoard[]): Promise<{ comparisons: Comparison[]; failures: string[] }> {
  const root = corpusPath(args, 'pcbench-dir');
  const baselineOf = readBaseline(corpusPath(args, 'baseline'));
  const unconnectedOf = readUnconnected(root);
  const jobs = boards.flatMap(({ id, timeoutSeconds }) =>
    ['unrouted.dsn', 'reference-routed.dsn'].map((file): BoardJob => ({ board: id, dsnPath: join(root, id, file), timeoutSeconds, job: 'calibrate', args: { root } })),
  );
  const outcomes = await runJobs<CalibrateResult>(jobs, { jobs: args.jobs });

  const comparisons: Comparison[] = [];
  const failures: string[] = [];
  boards.forEach(({ id, sha256 }, index) => {
    const [initial, routed] = [outcomes[2 * index], outcomes[2 * index + 1]];
    const baseline = baselineOf.get(sha256);
    if (baseline === undefined) failures.push(`FAILED ${id}: the baseline has no result for this board`);
    if (initial?.result === undefined) failures.push(`FAILED ${id}/unrouted.dsn: ${initial?.error}`);
    if (routed?.result === undefined) failures.push(`FAILED ${id}/reference-routed.dsn: ${routed?.error}`);
    if (baseline === undefined || initial?.result === undefined || routed?.result === undefined) return;

    const compareCount = (kind: LedgerKind, ours: number, theirs: number): Comparison => ({ board: id, kind, ours, baseline: theirs, agrees: ours === theirs });
    comparisons.push(compareCount('initial-unrouted', initial.result.unrouted, baseline.unrouted));
    const { preExisting } = initial.result;
    const agrees = preExisting > 0 === baseline.preExisting > 0;
    comparisons.push({ board: id, kind: 'pre-existing', ours: preExisting, baseline: baseline.preExisting, agrees });
    const unconnected = unconnectedOf.get(id);
    if (unconnected !== undefined) comparisons.push(compareCount('reference-unrouted', routed.result.unrouted, unconnected));
  });
  return { comparisons, failures };
}

/** Whether each threshold is met, with one line for the user. */
export function measureThresholds(comparisons: readonly Comparison[], boards: readonly ManifestBoard[]): { met: boolean; line: string }[] {
  const boardOf = new Map(boards.map((board) => [board.id, board]));
  return THRESHOLDS.map(({ what, of, counts, limit, prototype }) => {
    const all = comparisons.filter((comparison) => {
      const board = boardOf.get(comparison.board);
      return board !== undefined && of(comparison, board);
    });
    const count = all.filter(counts).length;
    // Compare before rounding for display. Multiplying a decimal limit by the total can lose an exact tie.
    const percent = all.length === 0 ? undefined : (count * 100) / all.length;
    const met = percent === undefined || ('atLeast' in limit ? percent >= limit.atLeast : percent <= limit.atMost);
    const bound = 'atLeast' in limit ? `at least ${limit.atLeast}%` : `at most ${limit.atMost}%`;
    const displayed = percent === undefined ? '' : ` (${percent.toFixed(1)}%)`;
    return { met, line: `${met ? 'met' : 'MISSED'} ${what}: ${count} of ${all.length}${displayed}, ${bound}; prototype ${prototype}` };
  });
}

/** Writes the ledger with `--write-ledger`. Otherwise returns one line for each difference from the committed one. */
function reconcile(args: BenchArgs, current: readonly LedgerEntry[]): string[] {
  if (args.flags['write-ledger'] === true) {
    // One entry per line, so that a change of one is one line in a diff.
    const lines = current.map((entry) => `    ${JSON.stringify(entry)}`).join(',\n');
    writeFileSync(LEDGER_FILE, `{\n  "schemaVersion": 1,\n  "entries": [${lines === '' ? '' : `\n${lines}\n  `}]\n}\n`);
    return [];
  }
  const key = ({ board, kind }: LedgerEntry): string => `${board} ${kind}`;
  const counts = ({ ours, baseline }: LedgerEntry): string => `ours ${ours}, baseline ${baseline}`;
  const { entries } = JSON.parse(readFileSync(LEDGER_FILE, 'utf8')) as Ledger;
  const ledgered = new Map(entries.map((entry) => [key(entry), entry]));
  const disagreeing = new Set(current.map(key));
  return [
    ...current.flatMap((entry) => {
      const known = ledgered.get(key(entry));
      if (known === undefined) return [`NOT IN LEDGER ${key(entry)}: ${counts(entry)}`];
      return counts(known) === counts(entry) ? [] : [`CHANGED ${key(entry)}: ${counts(entry)}, but ${counts(known)} in the ledger`];
    }),
    ...entries.filter((entry) => !disagreeing.has(key(entry))).map((entry) => `STALE ${key(entry)}: in the ledger, but no longer disagrees`),
  ];
}

interface BaselineCounts {
  readonly unrouted: number;
  readonly preExisting: number;
}

/** What the baseline counted on each board before it routed anything, by the hash of `unrouted.dsn`. */
function readBaseline(file: string): ReadonlyMap<string, BaselineCounts> {
  const baseline: unknown = JSON.parse(openCorpusFile([dirname(file)], file));
  return new Map(
    listAt(baseline, 'runs').map((run) => {
      const phases = objectAt(run, 'phases');
      const fanout = objectAt(phases, 'fanout');
      // The fanout phase is empty where it did not run. The autorouter was then the first to see the board.
      const first = 'before' in fanout ? fanout : objectAt(phases, 'autorouter');
      const connections = objectAt(objectAt(objectAt(first, 'before'), 'board_statistics'), 'connections');
      const counts = { unrouted: numberAt(connections, 'incomplete_count'), preExisting: numberAt(objectAt(run, 'quality'), 'pre_existing_violations') };
      return [stringAt(objectAt(run, 'fixture'), 'sha256'), counts];
    }),
  );
}

/** The unconnected count of KiCad for each routed reference, by board. KiCad's check is missing for some boards. */
function readUnconnected(root: string): ReadonlyMap<string, number> {
  const catalog: unknown = JSON.parse(openCorpusFile([root], join(root, 'catalog.json')));
  return new Map(
    listAt(catalog, 'boards').flatMap((entry) => {
      const routed = objectAt(entry, 'reference');
      if (!('kicad_drc_breakdown' in routed)) return [];
      return [[stringAt(entry, 'board_id'), numberAt(objectAt(routed, 'kicad_drc_breakdown'), 'unconnected_count')] as const];
    }),
  );
}
