import { join } from 'node:path';
import { UsageError } from '../args.js';
import { type BenchArgs, type BenchCommand, corpusPath } from './command.js';
import { openCorpusFile } from './corpus.js';
import type { ParseResult } from './jobs/parse.js';
import { listAt, stringAt } from './json.js';
import { readManifest, selectSet } from './manifest.js';
import { type BoardJob, type BoardOutcome, runJobs } from './runner.js';

/** The boards whose input wiring the SES must echo, with the number of their wires. */
const ECHOED_WIRES: ReadonlyMap<string, number> = new Map([
  ['ceoloide_corney_island_wired', 204],
  ['ceoloide_corney_island_wireless', 211],
]);

/** What ARCHITECTURE.md §3.2 counts for each normalisation on the unrouted parity boards. */
const NORMALISATIONS: readonly (readonly [code: string, expected: string])[] = [
  ['netless-pad-adopted', '169 on 19 boards'],
  ['hole-exempt', '63 on 10 boards'],
  ['cutout-exempt', 'on 3 boards'],
  ['rule-area-not-enforced', '8 on 6 boards'],
  ['outline-not-enforced', '2 on 2 boards'],
];

/** The ergogen-bench catalog has no time budget. This is the smallest one of PCBench. */
const ERGOGEN_TIMEOUT_SECONDS = 600;

type File = 'unrouted.dsn' | 'reference-routed.dsn';
interface ParseJob {
  readonly job: BoardJob;
  readonly file: File;
  readonly inParity: boolean;
}

/** Builds the board of every DSN of both corpora. */
export const parseCommand: BenchCommand = {
  flags: {},
  run: async (args) => {
    const jobs = selectJobs(args);
    const outcomes = await runJobs<ParseResult>(jobs.map(({ job }) => job), { jobs: args.jobs });
    const runs = outcomes.map((outcome, index) => ({ ...outcome, file: jobs[index]?.file, inParity: jobs[index]?.inParity === true }));

    const failures = runs.filter((run) => !isBuilt(run)).map((run) => `FAILED ${run.board}/${run.file}: ${run.error ?? run.result?.errors.join('; ')}`);
    const built = (['unrouted.dsn', 'reference-routed.dsn'] as const).map((file) => {
      const ofFile = runs.filter((run) => run.file === file);
      return `${file}: ${ofFile.filter(isBuilt).length} of ${ofFile.length} build a board without errors`;
    });
    const roundTripFailures = runs.flatMap(({ board, file, result }) =>
      result?.roundTrip === undefined || result.roundTrip === 'same' ? [] : [`ROUND TRIP FAILED ${board}/${file}: ${result.roundTrip}`],
    );
    const roundTrip = `write then reparse: ${runs.filter(({ result }) => result?.roundTrip === 'same').length} of ${runs.length} DSNs give back the same document`;
    const sum = (count: (result: ParseResult) => number): number => runs.reduce((total, { result }) => total + (result ? count(result) : 0), 0);
    const unresolved = sum(({ unresolvedPinRefs }) => unresolvedPinRefs);
    const pinRefs = `pin references: ${sum(({ pinRefs: all }) => all) - unresolved} resolved, ${unresolved} unresolved`;

    const isFiltered = args.set !== undefined || args.boards.length > 0;
    const echoes = [...ECHOED_WIRES].flatMap(([board, expected]) => {
      const run = runs.find((candidate) => candidate.board === board);
      if (run === undefined && isFiltered) return [];
      const actual = run?.result?.protectedWires ?? 0;
      return [{ met: actual === expected, line: `${board}: the SES echoes ${actual} protected wires, expected ${expected}` }];
    });

    const parityRuns = runs.filter(({ file, inParity }) => inParity && file === 'unrouted.dsn');
    const normalisations = NORMALISATIONS.map(([code, expected]) => {
      const counts = parityRuns.map(({ result }) => result?.warnings[code] ?? 0).filter((count) => count > 0);
      return `${code}: ${counts.reduce((a, b) => a + b, 0)} on ${counts.length} boards (§3.2: ${expected})`;
    });

    const echoLines = echoes.map(({ line }) => line);
    return {
      gateMet: failures.length === 0 && echoes.every(({ met }) => met) && runs.every(({ result }) => result?.roundTrip === 'same'),
      lines: [...failures, ...roundTripFailures, ...built, roundTrip, pinRefs, ...echoLines, `normalisations on ${parityRuns.length} unrouted parity boards:`, ...normalisations.map((line) => `  ${line}`)],
      summary: {
        built,
        roundTrip,
        pinRefs,
        echoes: echoLines,
        normalisations,
        boards: runs.map(({ board, file, status, error, result }) => ({ board, file, status, error, ...result })),
      },
    };
  },
};

const isBuilt = ({ status, result }: BoardOutcome<ParseResult>): boolean => status === 'ok' && result?.errors.length === 0;

/** One job per DSN. `--set` selects among the PCBench boards and so leaves out the ones of ergogen-bench. */
function selectJobs(args: BenchArgs): ParseJob[] {
  const pcbenchDir = corpusPath(args, 'pcbench-dir');
  const ergogenDir = join(corpusPath(args, 'ergogen-bench-dir'), 'boards');
  const manifest = readManifest();
  const parity = new Set(selectSet(manifest, 'parity').map(({ id }) => id));
  const parseJob = (root: string, board: string, file: File, timeoutSeconds: number): ParseJob => ({
    job: { board, dsnPath: join(root, board, file), timeoutSeconds, job: 'parse', args: { root, echo: ECHOED_WIRES.has(board) && file === 'unrouted.dsn' } },
    file,
    inParity: parity.has(board),
  });

  const ergogenBoards = args.set === undefined ? listAt(JSON.parse(openCorpusFile([ergogenDir], join(ergogenDir, 'catalog.json'))), 'boards') : [];
  const all = [
    ...selectSet(manifest, args.set ?? 'all').flatMap(({ id, timeoutSeconds }) => [
      parseJob(pcbenchDir, id, 'unrouted.dsn', timeoutSeconds),
      parseJob(pcbenchDir, id, 'reference-routed.dsn', timeoutSeconds),
    ]),
    ...ergogenBoards.map((entry) => parseJob(ergogenDir, stringAt(entry, 'board_id'), 'unrouted.dsn', ERGOGEN_TIMEOUT_SECONDS)),
  ];
  if (args.boards.length === 0) return all;
  const known = new Set(all.map(({ job }) => job.board));
  const unknown = args.boards.find((id) => !known.has(id));
  if (unknown !== undefined) throw new UsageError(`there is no board "${unknown}"${args.set === undefined ? '' : ` in the set "${args.set}"`}`);
  return all.filter(({ job }) => args.boards.includes(job.board));
}
