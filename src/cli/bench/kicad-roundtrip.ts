import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UsageError, countFlag, lengthFlag, textFlag } from '../args.js';
import type { BenchCommand } from './command.js';
import type { KicadRoundtripResult } from './jobs/kicad-roundtrip.js';
import { VARIANTS, VARIANT_FILE_KEYS, counts, variantsOf } from './kicad-export.js';
import { declaredFile, selectErgogenBoards } from './route.js';
import { type BoardJob, type BoardOutcome, runJobs } from './runner.js';

/** Like `bench route` for a board of ergogen-bench. */
const TIMEOUT_SECONDS = 600;

/** What all runs of one board and variant came to. */
interface RoundtripRecord {
  readonly board: string;
  readonly variant: string;
  readonly passed: boolean;
  /** Why it did not pass, over all runs. */
  readonly problems: readonly string[];
  /** Of the first run, if it finished. */
  readonly result?: KicadRoundtripResult;
}

/**
 * Takes each ergogen-bench board through export, `autoroute` and `applySesToKicadPcb`, and exports the routed board
 * again. A board passes if routing is complete with no router-introduced violation, the routed board keeps every
 * byte of the input around the inserted tracks, its export has nothing unrouted and no pre-existing violation the
 * input had not, and every run writes the same board.
 */
export const kicadRoundtripCommand: BenchCommand = {
  flags: {
    'ergogen-set': { type: 'string' },
    variant: { type: 'string' },
    dru: { type: 'boolean' },
    'edge-clearance': { type: 'string' },
    'hole-clearance': { type: 'string' },
    repeat: { type: 'string' },
    'report-only': { type: 'boolean' },
  },
  run: async (args) => {
    if (args.set !== undefined) throw new UsageError('kicad-roundtrip routes ergogen-bench boards: use --ergogen-set or --board, not --set');
    if ((textFlag(args.flags, 'ergogen-set') === undefined) === (args.boards.length === 0)) throw new UsageError('kicad-roundtrip needs one of --ergogen-set and --board');
    const variants = variantsOf(args.flags);
    const repeat = countFlag(args.flags, 'repeat') ?? 1;
    if (repeat < 1) throw new UsageError('--repeat must be at least 1');
    const edgeClearance = lengthFlag(args.flags, 'edge-clearance');
    const holeClearance = lengthFlag(args.flags, 'hole-clearance');
    const reportOnly = args.flags['report-only'] === true;
    const { root, ids, readJson } = selectErgogenBoards(args);
    if (ids.length === 0) throw new UsageError('no board is selected, so there is nothing to gate');

    const boardMeta = new Map(ids.map((board) => [board, readJson(board, 'board.json')]));
    const runs = ids.flatMap((board) => variants.map((variant) => ({ board, variant })));
    const jobs = runs.flatMap(({ board, variant }) =>
      Array.from({ length: repeat }, (_, run): BoardJob => {
        // Runs after the first write to a directory of their own, so that a difference can be looked into.
        const outPath = join(args.out, 'kicad-roundtrip', ...(run === 0 ? [] : [`repeat-${run + 1}`]), `${board}.${variant}.routed.kicad_pcb`);
        const pcbName = declaredFile(boardMeta.get(board), VARIANT_FILE_KEYS.get(variant) ?? '') ?? VARIANTS.get(variant) ?? '';
        return {
          board,
          dsnPath: join(root, 'boards', board, pcbName),
          timeoutSeconds: TIMEOUT_SECONDS,
          job: 'kicad-roundtrip',
          args: {
            root,
            outPath,
            dru: args.flags['dru'] === true,
            ...(edgeClearance === undefined ? {} : { edgeClearance }),
            ...(holeClearance === undefined ? {} : { holeClearance }),
          },
        };
      }),
    );
    for (const { args: { outPath } } of jobs) {
      mkdirSync(dirname(String(outPath)), { recursive: true });
      rmSync(String(outPath), { force: true }); // A board that fails must not leave the file of an earlier run.
    }
    const outcomes = await runJobs<KicadRoundtripResult>(jobs, { jobs: args.jobs });
    const records = runs.map(({ board, variant }, index) => recordOf(board, variant, outcomes.slice(index * repeat, (index + 1) * repeat)));

    const passed = records.filter((record) => record.passed).length;
    return {
      gateMet: reportOnly || passed === records.length,
      lines: [
        ...records.flatMap(linesOf),
        `passed: ${passed} of ${records.length} boards${reportOnly ? ', not gated' : ''} (${repeat} runs each)`,
      ],
      summary: { repeat, passed, records },
    };
  },
};

function recordOf(board: string, variant: string, runs: readonly BoardOutcome<KicadRoundtripResult>[]): RoundtripRecord {
  const results = runs.flatMap(({ result }) => result ?? []);
  const problems = new Set([
    ...runs.flatMap(({ status, error }) => (status === 'ok' ? [] : [`${status}: ${error ?? ''}`])),
    ...results.flatMap(problemsOf),
    ...(new Set(results.map(({ sha256 }) => sha256)).size > 1 ? ['not every run wrote the same board'] : []),
  ]);
  const [first] = runs;
  return {
    board,
    variant,
    passed: problems.size === 0,
    problems: [...problems],
    ...(first?.result === undefined ? {} : { result: first.result }),
  };
}

function problemsOf({ status, unrouted, routerIntroduced, intact, preExisting, reexported }: KicadRoundtripResult): string[] {
  const added = Object.entries(reexported.preExisting).flatMap(([kind, count]) => {
    const more = count - (preExisting[kind] ?? 0);
    return more > 0 ? [`${kind} ${more}`] : [];
  });
  return [
    ...(status === 'complete' && unrouted === 0 ? [] : [`routing is ${status}, ${unrouted} unrouted`]),
    ...(routerIntroduced === 0 ? [] : [`${routerIntroduced} router-introduced violations`]),
    ...(intact ? [] : ['the routed board is not the input with the tracks inserted at the end']),
    ...(reexported.unrouted === 0 ? [] : [`the routed board exports with ${reexported.unrouted} unrouted`]),
    ...(added.length === 0 ? [] : [`the routed board exports with pre-existing violations the input has not: ${added.join(', ')}`]),
  ];
}

function linesOf({ board, variant, passed, problems, result }: RoundtripRecord): string[] {
  return [
    `${passed ? 'PASSED' : 'FAILED'} ${board} (${variant})${passed ? '' : `: ${problems[0] ?? ''}`}`,
    ...problems.slice(1).map((problem) => `  ${problem}`),
    ...(result === undefined
      ? []
      : [
          `  rules: ${JSON.stringify(result.rules)}${result.dru === null ? '' : `, .kicad_dru: ${counts(result.dru)}`}`,
          ...(Object.keys(result.warnings).length === 0 ? [] : [`  warnings: ${counts(result.warnings)}`]),
          `  routed: ${result.status}, ${result.unrouted} unrouted, ${result.routerIntroduced} router-introduced; sha256 ${result.sha256}`,
          `  pre-existing: ${counts(result.preExisting)}; after the round trip: ${counts(result.reexported.preExisting)}`,
        ]),
  ];
}
