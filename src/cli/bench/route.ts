import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kicadDruToRuleOptions } from '../../kicad/index.js';
import { UsageError, countFlag, lengthFlag, textFlag } from '../args.js';
import { type BenchArgs, type BenchCommand, corpusPath } from './command.js';
import { positiveFlag } from '../commands/route.js';
import { openCorpusFile } from './corpus.js';
import type { RouteResult } from './jobs/route.js';
import { listAt, numberAt, objectAt, stringAt } from './json.js';
import { type SetName, readManifest, selectSet } from './manifest.js';
import { type BoardJob, type BoardOutcome, runJobs } from './runner.js';

/** The boards that need not be clean. Each entry needs the operator. */
export interface ParityLedger {
  readonly schemaVersion: 1;
  readonly entries: readonly { readonly board: string; readonly reason: string; readonly approvedBy: string }[];
}

const DEFAULT_LEDGER_FILE = fileURLToPath(new URL('../../../bench/parity-ledger.json', import.meta.url));

/** For a board of ergogen-bench, whose catalog has no time budget. */
const ERGOGEN_TIMEOUT_SECONDS = 600;

/** The catalog-priority sets of ergogen-bench. `gated` is every priority with a gate of its own; `all` is every board. */
const ERGOGEN_SETS: ReadonlyMap<string, readonly string[] | null> = new Map([
  ['required', ['required-goal']],
  ['harvest', ['corpus-harvest']],
  ['split', ['corpus-split']],
  ['diy', ['corpus-diy']],
  ['gated', ['required-goal', 'corpus-harvest', 'corpus-split', 'corpus-diy']],
  ['all', null],
]);

/** The limits of `--effort-limit`, `--max-passes` and `--max-lattice-nodes`, for the boards that the flags are given for. */
interface Limits {
  readonly effortLimit?: number;
  readonly maxPasses?: number;
  readonly maxLatticeNodes?: number;
}

/** In µm. */
interface Clearances {
  readonly edgeClearance?: number;
  readonly holeClearance?: number;
}

/** A board to route. */
interface Selected extends Pick<BoardJob, 'board' | 'dsnPath' | 'timeoutSeconds'> {
  readonly root: string;
  /** Whether the board is of ergogen-bench, whose rules the job reads from the board's folder. */
  readonly ergogen: boolean;
  /** Of the flags. */
  readonly rules: Clearances;
  readonly limits: Limits;
}

/** What all runs of one board came to. */
interface BoardRecord {
  readonly board: string;
  /** Not `complete` if any run is not. */
  readonly status: RouteResult['status'] | 'timeout' | 'crash';
  readonly clean: boolean;
  /** Of the slowest run. */
  readonly seconds: number;
  /** Of the first run that finished, like `expansions` and `sha256`. Null if none did. */
  readonly unrouted: number | null;
  readonly expansions: number | null;
  readonly sha256: string | null;
  /** The most of any run. */
  readonly routerIntroduced: number;
  /** The messages of all runs. */
  readonly internalLegality: readonly string[];
  /** Whether the runs that finished did not all write the same SES. */
  readonly differs: boolean;
  /** Whether the run through the worker protocol ended like the first one. Null without one, or if either timed out. */
  readonly viaWorker: 'same' | 'differs' | null;
  /** Why a run did not finish. */
  readonly error?: string;
}

/** Routes each board in a process of its own and verifies the result. */
export const routeCommand: BenchCommand = {
  flags: {
    'ergogen-set': { type: 'string' },
    'edge-clearance': { type: 'string' },
    'hole-clearance': { type: 'string' },
    'effort-limit': { type: 'string' },
    'max-passes': { type: 'string' },
    'max-lattice-nodes': { type: 'string' },
    'timeout-seconds': { type: 'string' },
    ledger: { type: 'string' },
    repeat: { type: 'string' },
    'min-clean': { type: 'string' },
    'report-only': { type: 'boolean' },
    'via-worker': { type: 'boolean' },
  },
  run: async (args) => {
    const repeat = countFlag(args.flags, 'repeat') ?? 1;
    if (repeat < 1) throw new UsageError('--repeat must be at least 1');
    const reportOnly = args.flags['report-only'] === true;
    const neededClean = minCleanFlag(args); // Checked even if it is not used.
    const minClean = reportOnly ? 0 : neededClean;
    const limits = limitsOf(args);
    const timeoutSeconds = positiveFlag(args.flags, 'timeout-seconds');
    const selected = (args.set === undefined ? selectErgogen(args) : selectPcbench(args, args.set)).map((board) => ({
      ...board,
      limits,
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    }));
    if (selected.length === 0) throw new UsageError('no board is selected, so there is nothing to gate');
    // Read before any board is routed, so that a bad ledger fails at once.
    const { entries } = JSON.parse(readFileSync(textFlag(args.flags, 'ledger') ?? DEFAULT_LEDGER_FILE, 'utf8')) as ParityLedger;
    const ledgered = new Set(reportOnly ? [] : entries.map(({ board }) => board));

    const viaWorker = args.flags['via-worker'] === true;
    const runs = repeat + Number(viaWorker);
    const jobs = selected.flatMap((board) => Array.from({ length: runs }, (_, run) => jobOf(board, args.out, run, run === repeat)));
    for (const { args: { sesPath } } of jobs) {
      mkdirSync(dirname(String(sesPath)), { recursive: true });
      rmSync(String(sesPath), { force: true }); // A board that fails must not leave the SES of an earlier run.
    }
    const outcomes = await runJobs<RouteResult>(jobs, { jobs: args.jobs });
    const boards = selected.map(({ board }, index) => recordOf(board, outcomes.slice(index * runs, (index + 1) * runs), repeat));

    const gated = boards.filter(({ board, clean }) => clean || !ledgered.has(board));
    // A quotient is the same float as the decimal of --min-clean if the two are equal.
    const isEnough = gated.length === 0 || gated.filter(({ clean }) => clean).length / gated.length >= minClean;
    const count = (what: (record: BoardRecord) => number): number => boards.reduce((sum, record) => sum + what(record), 0);
    const clean = count((record) => Number(record.clean));
    const illegal = [
      count(({ routerIntroduced }) => routerIntroduced),
      count(({ internalLegality }) => internalLegality.length),
      count(({ differs }) => Number(differs)),
      count((record) => Number(record.viaWorker === 'differs')),
    ] as const;
    const figures = [
      `clean: ${clean} of ${boards.length} boards (${((100 * clean) / boards.length).toFixed(1)}%), ${reportOnly ? 'not gated' : `${minClean} needed`}, ${boards.length - gated.length} excused by the ledger`,
      `router-introduced violations: ${illegal[0]}, internal-legality diagnostics: ${illegal[1]}, boards that differ between runs: ${illegal[2]} (${repeat} runs each)`,
      ...(viaWorker ? [`boards that differ through the worker protocol: ${illegal[3]} of ${count((record) => Number(record.viaWorker !== null))} compared`] : []),
    ];
    return {
      // Nothing excuses a result that is illegal or not deterministic.
      gateMet: isEnough && illegal.every((found) => found === 0),
      lines: [...boards.flatMap((record) => problemsOf(record, ledgered.has(record.board))), ...figures],
      summary: { repeat, figures, boards },
    };
  },
};

function problemsOf({ board, status, unrouted, error, routerIntroduced, internalLegality, differs, viaWorker }: BoardRecord, isLedgered: boolean): string[] {
  return [
    ...(status === 'complete' ? [] : [`${isLedgered ? 'LEDGERED' : 'NOT CLEAN'} ${board}: ${error ?? `${status}, ${unrouted} unrouted`}`]),
    ...(routerIntroduced === 0 ? [] : [`ILLEGAL ${board}: ${routerIntroduced} router-introduced violations`]),
    ...internalLegality.map((message) => `ILLEGAL ${board}: ${message}`),
    ...(differs ? [`DIFFERS ${board}: not every run wrote the same SES`] : []),
    ...(viaWorker === 'differs' ? [`DIFFERS ${board}: not the same SES through the worker protocol`] : []),
  ];
}

/** The resource limits of the flags, left out where there is no flag, so that the router keeps its default. */
function limitsOf({ flags }: BenchArgs): Limits {
  const effortLimit = countFlag(flags, 'effort-limit');
  const maxPasses = countFlag(flags, 'max-passes');
  const maxLatticeNodes = positiveFlag(flags, 'max-lattice-nodes');
  return {
    ...(effortLimit === undefined ? {} : { effortLimit }),
    ...(maxPasses === undefined ? {} : { maxPasses }),
    ...(maxLatticeNodes === undefined ? {} : { maxLatticeNodes }),
  };
}

function minCleanFlag({ flags }: BenchArgs): number {
  const text = textFlag(flags, 'min-clean') ?? '1';
  if (!/^(0(\.\d+)?|1(\.0+)?)$/.test(text)) throw new UsageError(`--min-clean must be from 0 to 1, not "${text}"`);
  return Number(text);
}

function selectPcbench(args: BenchArgs, set: SetName): Selected[] {
  if (args.flags['ergogen-set'] !== undefined) throw new UsageError('--set is of PCBench, and --ergogen-set of ergogen-bench: only one can be given');
  const root = corpusPath(args, 'pcbench-dir');
  const rules = rulesOf(args);
  const boards = selectSet(readManifest(), set);
  const unknown = args.boards.find((id) => !boards.some((board) => board.id === id));
  if (unknown !== undefined) throw new UsageError(`there is no board "${unknown}" in the set "${set}"`);
  return boards
    .filter(({ id }) => args.boards.length === 0 || args.boards.includes(id))
    .map(({ id, timeoutSeconds }) => ({ board: id, dsnPath: join(root, id, 'unrouted.dsn'), timeoutSeconds, root, ergogen: false, rules, limits: {} }));
}

function selectErgogen(args: BenchArgs): Selected[] {
  if ((textFlag(args.flags, 'ergogen-set') === undefined) === (args.boards.length === 0)) {
    throw new UsageError('route needs one of --set, --ergogen-set and --board');
  }
  const { root, ids, readJson } = selectErgogenBoards(args);
  const rules = rulesOf(args);
  return ids.map((id) => ({
    board: id,
    dsnPath: join(root, 'boards', id, declaredFile(readJson(id, 'board.json'), 'unrouted_dsn') ?? 'unrouted.dsn'),
    timeoutSeconds: ERGOGEN_TIMEOUT_SECONDS,
    root,
    ergogen: true,
    rules,
    limits: {},
  }));
}

/**
 * The ergogen-bench boards of `--ergogen-set` (a group in `boards/groups.json`, or a catalog-priority set), or of
 * `all` without it, restricted to those of `--board` if it is given. Groups keep their own order; catalog sets keep
 * catalog order. `readJson` reads a JSON file under `boards/`. Throws `UsageError` for an unknown set or board.
 */
export function selectErgogenBoards(args: BenchArgs): { root: string; ids: string[]; readJson: (...path: readonly string[]) => unknown } {
  const root = corpusPath(args, 'ergogen-bench-dir');
  const readJson = (...path: readonly string[]): unknown => JSON.parse(openCorpusFile([root], join(root, 'boards', ...path)));
  const catalog = listAt(readJson('catalog.json'), 'boards');
  const knownIds = new Set(catalog.map((entry) => stringAt(entry, 'board_id')));
  const groups = readErgogenGroups(root, readJson);

  const set = textFlag(args.flags, 'ergogen-set');
  let ids: string[];
  if (set === undefined) {
    ids = [...knownIds];
  } else {
    const groupBoards = groups.get(set);
    if (groupBoards !== undefined) {
      const missing = groupBoards.find((id) => !knownIds.has(id));
      if (missing !== undefined) throw new Error(`boards/groups.json group "${set}" references unknown board "${missing}"`);
      ids = [...groupBoards];
    } else {
      const priorities = ERGOGEN_SETS.get(set);
      if (priorities === undefined) {
        const choices =
          groups.size > 0
            ? `groups (${[...groups.keys()].join(', ')}) or catalog sets (${[...ERGOGEN_SETS.keys()].join(', ')})`
            : [...ERGOGEN_SETS.keys()].join(', ');
        throw new UsageError(`there is no ergogen-bench set "${set}", only ${choices}`);
      }
      ids = catalog
        .filter((entry) => priorities === null || priorities.includes(stringAt(entry, 'priority')))
        .map((entry) => stringAt(entry, 'board_id'));
    }
  }

  const unknown = args.boards.find((id) => !ids.includes(id));
  if (unknown !== undefined) throw new UsageError(`there is no board "${unknown}" in ergogen-bench`);
  return { root, ids: ids.filter((id) => args.boards.length === 0 || args.boards.includes(id)), readJson };
}

/** Reads `boards/groups.json` if present, mapping each group name to its board IDs in group order. */
function readErgogenGroups(root: string, readJson: (...path: readonly string[]) => unknown): Map<string, readonly string[]> {
  if (!existsSync(join(root, 'boards', 'groups.json'))) return new Map();
  const entries = Object.entries(objectAt(readJson('groups.json'), 'groups'));
  return new Map(
    entries.map(([name, group]) => [
      name,
      listAt(group, 'boards').map((id) => {
        if (typeof id !== 'string') throw new Error(`boards/groups.json group "${name}" has a non-string board id`);
        return id;
      }),
    ]),
  );
}

/** A relative filename declared under `files.<key>` in a `board.json` or catalog entry, if present. */
export function declaredFile(board: unknown, key: string): string | undefined {
  if (typeof board !== 'object' || board === null || !('files' in board)) return undefined;
  const files = (board as Readonly<Record<string, unknown>>)['files'];
  if (typeof files !== 'object' || files === null) return undefined;
  const value = (files as Readonly<Record<string, unknown>>)[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The `rule_profile` of a `board.json`, which not every board has. */
export function profileOf(board: unknown): Clearances {
  if (typeof board !== 'object' || board === null || !('rule_profile' in board)) return {};
  const profile = objectAt(board, 'rule_profile');
  return { edgeClearance: numberAt(profile, 'edge_clearance_um'), holeClearance: numberAt(profile, 'hole_clearance_um') };
}

/**
 * The lowered `.kicad_dru` of an ergogen-bench board: `files.rules` of its `board.json`, or `board.kicad_dru` if there
 * is one. Throws if the file is declared but missing, or cannot be parsed.
 */
export function boardDru(root: string, board: string, boardJson: unknown): ReturnType<typeof kicadDruToRuleOptions> | undefined {
  const declared = declaredFile(boardJson, 'rules');
  const file = declared ?? 'board.kicad_dru';
  const path = join(root, 'boards', board, file);
  if (declared === undefined && !existsSync(path)) return undefined;
  const dru = kicadDruToRuleOptions(openCorpusFile([root], path));
  if (dru.options === undefined) throw new Error(`${file}: ${dru.diagnostics.map(({ message }) => message).join('; ')}`);
  return dru;
}

/** The rules of the flags. */
function rulesOf({ flags }: BenchArgs): Clearances {
  const edgeClearance = lengthFlag(flags, 'edge-clearance');
  const holeClearance = lengthFlag(flags, 'hole-clearance');
  return { ...(edgeClearance === undefined ? {} : { edgeClearance }), ...(holeClearance === undefined ? {} : { holeClearance }) };
}

/** Runs after the first write to a directory of their own, so that a difference can be looked into. */
function jobOf({ board, dsnPath, timeoutSeconds, root, ergogen, rules, limits }: Selected, out: string, run: number, viaWorker: boolean): BoardJob {
  const directory = viaWorker ? ['via-worker'] : run === 0 ? [] : [`repeat-${run + 1}`];
  const sesPath = join(out, 'route', ...directory, `${board}.ses`);
  return { board, dsnPath, timeoutSeconds, job: 'route', args: { root, ergogen, sesPath, viaWorker, ...rules, ...limits } };
}

/** The first `repeat` of the runs are direct. One more, if there is one, is through the worker protocol. */
function recordOf(board: string, runs: readonly BoardOutcome<RouteResult>[], repeat: number): BoardRecord {
  const viaWorker = compareOutcomes(runs[0], runs[repeat]);
  const results = runs.flatMap(({ result }) => result ?? []);
  const [first] = results;
  const failed = runs.find(({ result }) => result === undefined);
  const routerIntroduced = Math.max(0, ...results.map((result) => result.routerIntroduced));
  const internalLegality = [...new Set(results.flatMap((result) => result.internalLegality))];
  const differs = new Set(runs.slice(0, repeat).flatMap(({ result }) => result?.sha256 ?? [])).size > 1;
  const isComplete = failed === undefined && results.every(({ status, unrouted }) => status === 'complete' && unrouted === 0);
  return {
    board,
    status: failed !== undefined ? (failed.status === 'timeout' ? 'timeout' : 'crash') : isComplete ? 'complete' : 'partial',
    clean: isComplete && routerIntroduced === 0 && internalLegality.length === 0 && !differs && viaWorker !== 'differs',
    seconds: Math.max(...runs.map(({ seconds }) => seconds)),
    unrouted: first?.unrouted ?? null,
    expansions: first?.expansions ?? null,
    sha256: first?.sha256 ?? null,
    routerIntroduced,
    internalLegality,
    differs,
    viaWorker,
    ...(failed === undefined ? {} : { error: failed.error ?? '' }),
  };
}

/** A run that fails on its own must fail with the same error through the worker protocol. */
function compareOutcomes(direct: BoardOutcome<RouteResult> | undefined, viaWorker: BoardOutcome<RouteResult> | undefined): BoardRecord['viaWorker'] {
  if (direct === undefined || viaWorker === undefined || direct.status === 'timeout' || viaWorker.status === 'timeout') return null;
  return (direct.result?.sha256 ?? direct.error) === (viaWorker.result?.sha256 ?? viaWorker.error) ? 'same' : 'differs';
}
