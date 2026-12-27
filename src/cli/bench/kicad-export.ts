import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type FlagValues, UsageError, textFlag } from '../args.js';
import type { BenchCommand } from './command.js';
import { type KicadExportResult, PROJECT_RULES } from './jobs/kicad-export.js';
import { declaredFile, selectErgogenBoards } from './route.js';
import { type BoardJob, type BoardOutcome, runJobs } from './runner.js';

/** The board file of each variant: as committed, and as loaded and saved by KiCad 10. */
export const VARIANTS: ReadonlyMap<string, string> = new Map([
  ['committed', 'unrouted.kicad_pcb'],
  ['kicad10', 'unrouted.kicad10.kicad_pcb'],
]);

/** The `files` key in `board.json` for each variant. */
export const VARIANT_FILE_KEYS: ReadonlyMap<string, string> = new Map([
  ['committed', 'unrouted_kicad_pcb'],
  ['kicad10', 'unrouted_kicad10_pcb'],
]);

/** Like `bench route` for a board of ergogen-bench. */
const TIMEOUT_SECONDS = 600;

/** What one board and variant came to. */
interface ExportRecord {
  readonly board: string;
  readonly variant: string;
  readonly passed: boolean;
  /** Why it did not pass. */
  readonly problems: readonly string[];
  readonly result?: KicadExportResult;
}

/**
 * Exports the `.kicad_pcb` of each ergogen-bench board and compares what `loadBoard` reads from our DSN with what it
 * reads from KiCad's own `unrouted.dsn`. A board passes if the export has no error and the two agree.
 */
export const kicadExportCommand: BenchCommand = {
  flags: { 'ergogen-set': { type: 'string' }, variant: { type: 'string' } },
  run: async (args) => {
    if (args.set !== undefined) throw new UsageError('kicad-export compares ergogen-bench boards: use --ergogen-set or --board, not --set');
    if ((textFlag(args.flags, 'ergogen-set') === undefined) === (args.boards.length === 0)) throw new UsageError('kicad-export needs one of --ergogen-set and --board');
    const variants = variantsOf(args.flags);
    const { root, ids, readJson } = selectErgogenBoards(args);
    if (ids.length === 0) throw new UsageError('no board is selected, so there is nothing to gate');

    const boardMeta = new Map(
      ids.map((board) => [board, existsSync(join(root, 'boards', board, 'board.json')) ? readJson(board, 'board.json') : undefined]),
    );
    const runs = ids.flatMap((board) => variants.map((name) => ({ board, variant: name })));
    const jobs = runs.map(({ board, variant: name }): BoardJob => {
      const meta = boardMeta.get(board);
      const dsnName = declaredFile(meta, 'unrouted_dsn') ?? 'unrouted.dsn';
      const pcbName = declaredFile(meta, VARIANT_FILE_KEYS.get(name) ?? '') ?? VARIANTS.get(name) ?? '';
      return {
        board,
        dsnPath: join(root, 'boards', board, dsnName),
        timeoutSeconds: TIMEOUT_SECONDS,
        job: 'kicad-export',
        args: { root, pcbPath: join(root, 'boards', board, pcbName) },
      };
    });
    const outcomes = await runJobs<KicadExportResult>(jobs, { jobs: args.jobs });
    const records = outcomes.map((outcome, index) => recordOf(runs[index]?.variant ?? '', outcome));

    const passed = records.filter((record) => record.passed).length;
    const lines = records.flatMap(({ board, variant: name, passed: ok, problems, result }) => [
      `${ok ? 'PASSED' : 'FAILED'} ${board} (${name})${ok ? '' : `: ${problems[0] ?? ''}`}`,
      ...problems.slice(1).map((problem) => `  ${problem}`),
      ...(result?.compared[PROJECT_RULES] === undefined ? [] : ['  rules: the reference has the net classes of unrouted.kicad_pro, which the .kicad_pcb does not hold']),
      ...(result?.unrouted === undefined ? [] : [`  unrouted: ${result.unrouted.ours}, the reference ${result.unrouted.reference}`]),
      ...(result?.preExisting === undefined
        ? []
        : [`  pre-existing: ${counts(result.preExisting.ours)}, the reference ${counts(result.preExisting.reference)}`]),
    ]);
    return {
      gateMet: passed === records.length,
      lines: [...lines, `passed: ${passed} of ${records.length} boards`],
      summary: { passed, records },
    };
  },
};

/** The variants of `--variant committed|kicad10|both`, `committed` without it. */
export function variantsOf(flags: FlagValues): string[] {
  const variant = textFlag(flags, 'variant') ?? 'committed';
  const variants = variant === 'both' ? [...VARIANTS.keys()] : [variant];
  if (!variants.every((name) => VARIANTS.has(name))) throw new UsageError(`--variant must be committed, kicad10 or both, not "${variant}"`);
  return variants;
}

function recordOf(variant: string, { board, status, error, result }: BoardOutcome<KicadExportResult>): ExportRecord {
  if (result === undefined) return { board, variant, passed: false, problems: [`${status}: ${error ?? ''}`] };
  const problems = [...result.errors, ...result.mismatches];
  return { board, variant, passed: problems.length === 0, problems, result };
}

/** Such as `clearance 2, short 1`, by kind in alphabetical order; `none` if empty. */
export const counts = (byKind: Readonly<Record<string, number>>): string => {
  const entries = Object.entries(byKind).sort(([a], [b]) => (a < b ? -1 : 1));
  return entries.length === 0 ? 'none' : entries.map(([kind, count]) => `${kind} ${count}`).join(', ');
};
