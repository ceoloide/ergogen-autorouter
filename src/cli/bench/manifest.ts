import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DsnParseError, parseDsn } from '../../index.js';
import { UsageError } from '../args.js';
import { type BenchArgs, type BenchCommand, type BenchResult, corpusPath } from './command.js';
import { openCorpusFile } from './corpus.js';
import { listAt, numberAt, objectAt, stringAt } from './json.js';

export interface ManifestBoard {
  id: string;
  tier: 'A' | 'B' | 'C' | 'D' | 'S';
  /** Whether the catalog has the board in Tier T, which overlaps the other tiers. */
  canary: boolean;
  /** Of `unrouted.dsn`. */
  sha256: string;
  dsnLayers: number;
  planeCount: number;
  /** Whether the baseline left no connection unrouted and introduced no violation. */
  baselineClean: boolean;
  timeoutSeconds: number;
  deferred: boolean;
}

export interface Manifest {
  schemaVersion: 1;
  baselineVersion: string;
  /** Sorted by id. */
  boards: ManifestBoard[];
}

export type SetName =
  | 'all'
  | 'in-scope'
  | 'parity'
  | 'beat'
  | 'deferred'
  | 'canary'
  | 'multilayer-gt4'
  | 'deferred-clean'
  | 'tier-s'
  | 'tier-s-clean'
  | 'tier-s-beat'
  | 'tier-a'
  | 'tier-b'
  | 'tier-c'
  | 'tier-d'
  | 'a-2l-noplane'
  | 'bc-2l-noplane';

const inParity = ({ deferred, baselineClean }: ManifestBoard): boolean => !deferred && baselineClean;
const inParityTier = (...tiers: readonly ManifestBoard['tier'][]) => (board: ManifestBoard): boolean => inParity(board) && tiers.includes(board.tier);
const isSimple = ({ dsnLayers, planeCount }: ManifestBoard): boolean => dsnLayers === 2 && planeCount === 0;

const SETS: Readonly<Record<SetName, (board: ManifestBoard) => boolean>> = {
  all: () => true,
  'in-scope': ({ deferred }) => !deferred,
  parity: inParity,
  beat: ({ deferred, baselineClean }) => !deferred && !baselineClean,
  deferred: ({ deferred }) => deferred,
  canary: (board) => inParity(board) && board.canary,
  'multilayer-gt4': ({ dsnLayers }) => dsnLayers > 4,
  'deferred-clean': ({ deferred, baselineClean }) => deferred && baselineClean,
  'tier-s': ({ tier }) => tier === 'S',
  'tier-s-clean': ({ tier, baselineClean }) => tier === 'S' && baselineClean,
  'tier-s-beat': ({ tier, baselineClean }) => tier === 'S' && !baselineClean,
  'tier-a': inParityTier('A'),
  'tier-b': inParityTier('B'),
  'tier-c': inParityTier('C'),
  'tier-d': inParityTier('D'),
  'a-2l-noplane': (board) => inParityTier('A')(board) && isSimple(board),
  'bc-2l-noplane': (board) => inParityTier('B', 'C')(board) && isSimple(board),
};

export function isSetName(name: string): name is SetName {
  return Object.hasOwn(SETS, name);
}

/** The boards of a set, in manifest order. The tiers, `canary` and the `noplane` sets are subsets of `parity`; the Tier S and `multilayer-gt4` sets are subsets of `deferred`. */
export function selectSet(manifest: Manifest, set: SetName): ManifestBoard[] {
  return manifest.boards.filter(SETS[set]);
}

const MANIFEST_FILE = fileURLToPath(new URL('../../../bench/pcbench-manifest.json', import.meta.url));

/** The committed manifest. */
export function readManifest(): Manifest {
  return JSON.parse(readFileSync(MANIFEST_FILE, 'utf8')) as Manifest;
}

/** Writes or checks the committed manifest. */
export const manifestCommand: BenchCommand = {
  flags: { check: { type: 'boolean' } },
  run: (args) => {
    if (args.set !== undefined || args.boards.length > 0) throw new UsageError('the manifest is always of all boards: --set and --board do not apply');
    const { manifest, problems } = generateManifest(corpusPath(args, 'pcbench-dir'), corpusPath(args, 'baseline'));
    return args.flags['check'] === true ? check(manifest, problems) : write(manifest, problems);
  },
};

function write(manifest: Manifest, problems: readonly string[]): BenchResult {
  if (problems.length === 0) {
    const { boards, ...head } = manifest;
    // One board per line, so that a change of one is one line in a diff.
    const lines = boards.map((board) => `    ${JSON.stringify(board)}`).join(',\n');
    writeFileSync(MANIFEST_FILE, `${JSON.stringify(head, null, 2).replace(/\n}$/, '')},\n  "boards": [\n${lines}\n  ]\n}\n`);
  }
  return result(manifest, problems);
}

function check(manifest: Manifest, problems: readonly string[]): BenchResult {
  return result(manifest, [...problems, ...differences(readManifest(), manifest)]);
}

function result(manifest: Manifest, problems: readonly string[]): BenchResult {
  const sets = Object.fromEntries(Object.entries(SETS).map(([name, includes]) => [name, manifest.boards.filter(includes).length]));
  const sizes = Object.entries(sets).map(([name, size]) => `${name} ${size}`);
  return {
    gateMet: problems.length === 0,
    lines: [...problems, `baseline ${manifest.baselineVersion}: ${sizes.join(', ')}`],
    summary: { baselineVersion: manifest.baselineVersion, sets, problems },
  };
}

/** One line for each field in which a board of the corpus differs from the committed manifest. */
function differences(committed: Manifest, current: Manifest): string[] {
  const currentById = new Map(current.boards.map((board) => [board.id, board]));
  const committedIds = new Set(committed.boards.map(({ id }) => id));
  const describe = (id: string, before: object, after: object): string[] => {
    const old = new Map<string, unknown>(Object.entries(before));
    return Object.entries(after)
      .filter(([key, value]) => key !== 'boards' && old.get(key) !== value)
      .map(([key, value]) => `${id}: ${key} is ${value}, but ${old.get(key)} in the manifest`);
  };
  return [
    ...describe('manifest', committed, current),
    ...committed.boards.flatMap((board) => {
      const now = currentById.get(board.id);
      return now === undefined ? [`${board.id}: in the manifest, but not in the corpus`] : describe(board.id, board, now);
    }),
    ...current.boards.filter(({ id }) => !committedIds.has(id)).map(({ id }) => `${id}: not in the manifest`),
  ];
}

/** Builds the manifest from the corpus. A board that cannot be classified is left out and reported in `problems`. */
function generateManifest(pcbenchDir: string, baselineFile: string): { manifest: Manifest; problems: string[] } {
  const catalog: unknown = JSON.parse(openCorpusFile([pcbenchDir], join(pcbenchDir, 'catalog.json')));
  const baseline: unknown = JSON.parse(openCorpusFile([dirname(baselineFile)], baselineFile));
  const cleanByHash = new Map(
    listAt(baseline, 'runs').map((run) => {
      const quality = objectAt(run, 'quality');
      const clean = numberAt(quality, 'unrouted_connections') === 0 && numberAt(quality, 'router_introduced_violations') === 0;
      return [stringAt(objectAt(run, 'fixture'), 'sha256'), clean];
    }),
  );

  const boards: ManifestBoard[] = [];
  const problems: string[] = [];
  for (const entry of listAt(catalog, 'boards')) {
    const id = stringAt(entry, 'board_id');
    try {
      boards.push(classify(id, entry, openCorpusFile([pcbenchDir], join(pcbenchDir, id, 'unrouted.dsn')), cleanByHash));
    } catch (error) {
      problems.push(`${id}: ${error instanceof Error ? error.message : error}`);
    }
  }
  boards.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { manifest: { schemaVersion: 1, baselineVersion: stringAt(baseline, 'version_label'), boards }, problems };
}

function classify(id: string, entry: unknown, dsn: string, cleanByHash: ReadonlyMap<string, boolean>): ManifestBoard {
  const sha256 = createHash('sha256').update(dsn).digest('hex');
  const baselineClean = cleanByHash.get(sha256);
  if (baselineClean === undefined) throw new Error(`the baseline has no result for unrouted.dsn with the sha256 ${sha256}`);
  const { document, diagnostics } = parseDsn(dsn);
  if (document === undefined) throw new DsnParseError(diagnostics);
  const tier = readTier(stringAt(entry, 'tier'));
  const dsnLayers = document.structure.layers.length;
  return {
    id,
    tier,
    canary: listAt(entry, 'tags').includes('tier-t'),
    sha256,
    dsnLayers,
    planeCount: document.structure.planes.length,
    baselineClean,
    timeoutSeconds: readDuration(stringAt(entry, 'timeout_budget')),
    deferred: tier === 'S' || dsnLayers > 4,
  };
}

function readTier(text: string): ManifestBoard['tier'] {
  if (text === 'A' || text === 'B' || text === 'C' || text === 'D' || text === 'S') return text;
  throw new Error(`unknown tier "${text}"`);
}

/** The seconds in `hh:mm:ss`. */
function readDuration(text: string): number {
  const [, hours, minutes, seconds] = /^(\d+):(\d\d):(\d\d)$/.exec(text) ?? [];
  if (seconds === undefined) throw new Error(`"${text}" is not a duration`);
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}
