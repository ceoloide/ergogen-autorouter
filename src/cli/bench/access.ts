import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UNIT_NM } from '../../geom/units.js';
import type { AccessKind } from '../../router/access.js';
import { UsageError } from '../args.js';
import { type BenchArgs, type BenchCommand, corpusPath } from './command.js';
import type { AccessResult } from './jobs/access.js';
import { readManifest, selectSet } from './manifest.js';
import { type BoardJob, runJobs } from './runner.js';

/** The terminals that may have no access. Each entry needs the operator. */
export interface AccessLedger {
  readonly schemaVersion: 1;
  /** `pad` is the component and the pin, as in a pin reference. */
  readonly entries: readonly { readonly board: string; readonly pad: string; readonly reason: string }[];
}

const LEDGER_FILE = fileURLToPath(new URL('../../../bench/access-ledger.json', import.meta.url));

const KINDS: readonly AccessKind[] = ['full-width-center', 'on-net-node', 'necked-center', 'necked-edge', 'in-plane', 'necked-to-plane', 'none'];

/** Counts how the wires can end at the pads of each board. The set is `parity` by default. */
export const accessCommand: BenchCommand = {
  flags: {},
  run: async (args) => {
    const outcomes = await runJobs<AccessResult>(selectJobs(args), { jobs: args.jobs });
    const failures = outcomes.filter(({ result }) => result === undefined).map(({ board, error }) => `FAILED ${board}: ${error}`);
    const boards = outcomes.flatMap(({ board, result }) => (result === undefined ? [] : [{ board, ...result }]));

    const { entries } = JSON.parse(readFileSync(LEDGER_FILE, 'utf8')) as AccessLedger;
    const ledgered = new Set(entries.map(({ board, pad }) => JSON.stringify([board, pad])));
    const unreachable = boards.flatMap(({ board, restricted }) =>
      restricted.filter(({ pad, kind }) => kind === 'none' && !ledgered.has(JSON.stringify([board, pad]))).map(({ pad }) => `NO ACCESS ${board} ${pad}`),
    );
    const refined = boards.filter(({ k }) => k === 8).map(({ board, noneAtK4 }) => `REFINED ${board} to k = 8, no access at k = 4: ${noneAtK4.join(', ')}`);

    const census = KINDS.map((kind) => {
      const counts = boards.map((result) => result.counts[kind] ?? 0).filter((count) => count > 0);
      const widths = kind.startsWith('necked') ? boards.flatMap(({ restricted }) => restricted.flatMap((terminal) => (terminal.kind === kind ? [terminal.width ?? 0] : []))) : [];
      return `${kind}: ${sum(counts)} on ${counts.length} boards${widths.length === 0 ? '' : `, widest entry of each ${rangeInUm(widths)} µm`}`;
    });
    census.push(`refined to k = 8: ${refined.length} boards`);
    const total = sum(boards.flatMap(({ counts }) => Object.values(counts)));
    return {
      gateMet: failures.length === 0 && unreachable.length === 0,
      lines: [...failures, ...unreachable, ...refined, `access of ${total} terminals on ${boards.length} boards:`, ...census.map((line) => `  ${line}`)],
      summary: { failures, unreachable, census, boards },
    };
  },
};

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** The smallest and the largest of some lengths in units. */
function rangeInUm(lengths: readonly number[]): string {
  const inUm = (length: number): number => (length * UNIT_NM) / 1000;
  const [low, high] = [inUm(Math.min(...lengths)), inUm(Math.max(...lengths))];
  return low === high ? `${low}` : `${low} to ${high}`;
}

function selectJobs(args: BenchArgs): BoardJob[] {
  const root = corpusPath(args, 'pcbench-dir');
  const set = args.set ?? 'parity';
  const boards = selectSet(readManifest(), set);
  const unknown = args.boards.find((id) => !boards.some((board) => board.id === id));
  if (unknown !== undefined) throw new UsageError(`there is no board "${unknown}" in the set "${set}"`);
  return boards
    .filter(({ id }) => args.boards.length === 0 || args.boards.includes(id))
    .map(({ id, timeoutSeconds }) => ({ board: id, dsnPath: join(root, id, 'unrouted.dsn'), timeoutSeconds, job: 'access', args: { root } }));
}
