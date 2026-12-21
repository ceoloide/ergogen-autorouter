import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { type Diagnostic, type RuleOptions, autoroute } from '../../index.js';
import { type ConvertedBoard, convertBoard } from '../../kicad/export.js';
import { applySesToBoard } from '../../kicad/import.js';
import { KICAD_DEFAULT_RULES, kicadDruToRuleOptions, kicadProToRuleOptions, mergeRuleOptions } from '../../kicad/index.js';
import { type FlagValues, RULE_FLAGS, UsageError, readArgs, ruleOptions, textFlag } from '../args.js';
import { ROUTE_FLAGS, autorouteOptions, printResult } from './route.js';

type Subcommand = (args: readonly string[]) => Promise<number> | number;

const SUBCOMMANDS: ReadonlyMap<string, Subcommand> = new Map<string, Subcommand>([
  ['export', exportCommand],
  ['apply', applyCommand],
  ['route', routeCommand],
  ['dru', druCommand],
  ['pro', proCommand],
]);

/** Runs `kicad export`, `kicad apply`, `kicad route`, `kicad dru` or `kicad pro`. */
export function kicad([name = '', ...args]: readonly string[]): Promise<number> | number {
  const subcommand = SUBCOMMANDS.get(name);
  if (subcommand === undefined) throw new UsageError(`kicad needs one of these commands: ${[...SUBCOMMANDS.keys()].join(', ')}`);
  return subcommand(args);
}

const BOARD_FLAGS = { pro: { type: 'string' }, output: { type: 'string', short: 'o' } } as const;
const DRU = { dru: { type: 'string' } } as const;

/** Writes the DSN of a `.kicad_pcb`. Returns 2, without a DSN, if the board cannot be exported. */
function exportCommand(args: readonly string[]): number {
  const { flags, positionals } = readArgs(args, BOARD_FLAGS);
  const [pcbPath, ...extra] = positionals;
  const dsnPath = textFlag(flags, 'output');
  if (pcbPath === undefined || extra.length > 0 || !dsnPath) throw new UsageError('kicad export takes one .kicad_pcb file, and -o with the DSN file to write');
  const board = exportBoard(pcbPath, flags);
  if (!board) return 2;
  writeFileSync(dsnPath, board.dsn);
  return 0;
}

/** Adds the router's tracks of an SES to the `.kicad_pcb` it was routed from. */
function applyCommand(args: readonly string[]): number {
  const { flags, positionals } = readArgs(args, { ...BOARD_FLAGS, ...DRU, ...RULE_FLAGS });
  const [pcbPath, sesPath, ...extra] = positionals;
  const outPath = textFlag(flags, 'output');
  if (pcbPath === undefined || sesPath === undefined || extra.length > 0 || !outPath) {
    throw new UsageError('kicad apply takes a .kicad_pcb file and an SES file, and -o with the .kicad_pcb file to write');
  }
  const board = exportBoard(pcbPath, flags);
  if (!board) return 2;
  const rules = kicadRules(flags, board.boardRules);
  writeFileSync(outPath, applySesToBoard(board, readFileSync(sesPath, 'utf8'), rules));
  return 0;
}

/**
 * Exports a `.kicad_pcb`, routes it and writes it with the router's tracks, also if connections are missing.
 * Returns 0 iff none is, like `route`.
 */
async function routeCommand(args: readonly string[]): Promise<number> {
  const { flags, positionals } = readArgs(args, { ...BOARD_FLAGS, ...DRU, ...ROUTE_FLAGS });
  const [pcbPath, ...extra] = positionals;
  const outPath = textFlag(flags, 'output');
  if (pcbPath === undefined || extra.length > 0 || !outPath) throw new UsageError('kicad route takes one .kicad_pcb file, and -o with the .kicad_pcb file to write');
  const board = exportBoard(pcbPath, flags);
  if (!board) return 2;
  const rules = kicadRules(flags, board.boardRules);
  const { ses, ...result } = await autoroute(board.dsn, autorouteOptions(flags, rules));
  writeFileSync(outPath, applySesToBoard(board, ses, rules));
  return printResult(result, flags);
}

/** Prints what a `.kicad_dru` lowers to. Returns 2 if it cannot be read. */
function druCommand(args: readonly string[]): number {
  const { flags, positionals } = readArgs(args, { json: { type: 'boolean' } });
  const [druPath, ...extra] = positionals;
  if (druPath === undefined || extra.length > 0) throw new UsageError('kicad dru takes one .kicad_dru file');
  const lowered = kicadDruToRuleOptions(readFileSync(druPath, 'utf8'));
  if (flags['json'] === true) {
    console.log(JSON.stringify(lowered));
  } else {
    printDiagnostics(lowered.diagnostics);
    for (const { outcome, rule, constraint, approximated } of lowered.outcomes) {
      console.log(`${outcome}: ${constraint} of rule ${JSON.stringify(rule)}${approximated ? ', approximated' : ''}`);
    }
    if (lowered.options !== undefined) console.log(`options: ${JSON.stringify(lowered.options)}`);
  }
  return lowered.options === undefined ? 2 : 0;
}

/** Print standalone project overrides, including nominal class rules. */
function proCommand(args: readonly string[]): number {
  const { flags, positionals } = readArgs(args, { json: { type: 'boolean' } });
  const [path, ...extra] = positionals;
  if (path === undefined || extra.length > 0) throw new UsageError('kicad pro takes one .kicad_pro file');
  const lowered = kicadProToRuleOptions(readFileSync(path, 'utf8'));
  if (flags['json'] === true) {
    console.log(JSON.stringify(lowered));
  } else {
    printDiagnostics(lowered.diagnostics);
    if (lowered.options !== undefined) console.log(`options: ${JSON.stringify(lowered.options)}`);
  }
  return lowered.options === undefined ? 2 : 0;
}

/** Read the project once, preferring an explicit path over a same-stem sibling. */
function exportBoard(pcbPath: string, flags: FlagValues): ConvertedBoard | undefined {
  let path = textFlag(flags, 'pro');
  if (path === undefined && pcbPath.endsWith('.kicad_pcb')) {
    const sibling = pcbPath.slice(0, -'.kicad_pcb'.length) + '.kicad_pro';
    if (existsSync(sibling)) path = sibling;
  }
  const options = path === undefined ? {} : { project: readFileSync(path, 'utf8') };
  const { board, diagnostics } = convertBoard(readFileSync(pcbPath, 'utf8'), options);
  printDiagnostics(diagnostics);
  return board;
}

/** The DSN already contains the project's resolved classes, including composite classes. */
function kicadRules(flags: FlagValues, boardRules?: RuleOptions): RuleOptions {
  const druPath = textFlag(flags, 'dru');
  return mergeRuleOptions(KICAD_DEFAULT_RULES, boardRules, druPath === undefined ? undefined : druRules(druPath), ruleOptions(flags));
}

/** The rules of a `.kicad_dru`, after printing the diagnostics of its lowering. */
function druRules(path: string): RuleOptions {
  const { options, diagnostics } = kicadDruToRuleOptions(readFileSync(path, 'utf8'));
  printDiagnostics(diagnostics);
  if (options === undefined) throw new Error(`--dru ${path} cannot be read`);
  return options;
}

/** One line on stderr per diagnostic, as `route` prints them, with the position where there is one. */
function printDiagnostics(diagnostics: readonly Diagnostic[]): void {
  for (const { severity, code, message, pos } of diagnostics) {
    console.error(`${severity} ${code}: ${pos === undefined ? '' : `${pos.line}:${pos.column}: `}${message}`);
  }
}
