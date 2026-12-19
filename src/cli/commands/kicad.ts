import { readFileSync, writeFileSync } from 'node:fs';
import { type Diagnostic, type RuleOptions, autoroute } from '../../index.js';
import { KICAD_DEFAULT_RULES, applySesToKicadPcb, convertKicadPcb, kicadDruToRuleOptions, mergeRuleOptions } from '../../kicad/index.js';
import { type FlagValues, RULE_FLAGS, UsageError, readArgs, ruleOptions, textFlag } from '../args.js';
import { ROUTE_FLAGS, autorouteOptions, printResult } from './route.js';

type Subcommand = (args: readonly string[]) => Promise<number> | number;

const SUBCOMMANDS: ReadonlyMap<string, Subcommand> = new Map<string, Subcommand>([
  ['export', exportCommand],
  ['apply', applyCommand],
  ['route', routeCommand],
  ['dru', druCommand],
]);

/** Runs `kicad export`, `kicad apply`, `kicad route` or `kicad dru`. */
export function kicad([name = '', ...args]: readonly string[]): Promise<number> | number {
  const subcommand = SUBCOMMANDS.get(name);
  if (subcommand === undefined) throw new UsageError(`kicad needs one of these commands: ${[...SUBCOMMANDS.keys()].join(', ')}`);
  return subcommand(args);
}

const OUTPUT = { output: { type: 'string', short: 'o' } } as const;
const DRU = { dru: { type: 'string' } } as const;

/** Writes the DSN of a `.kicad_pcb`. Returns 2, without a DSN, if the board cannot be exported. */
function exportCommand(args: readonly string[]): number {
  const { flags, positionals } = readArgs(args, OUTPUT);
  const [pcbPath, ...extra] = positionals;
  const dsnPath = textFlag(flags, 'output');
  if (pcbPath === undefined || extra.length > 0 || !dsnPath) throw new UsageError('kicad export takes one .kicad_pcb file, and -o with the DSN file to write');
  const dsn = exportBoard(readFileSync(pcbPath, 'utf8'));
  if (dsn === undefined) return 2;
  writeFileSync(dsnPath, dsn);
  return 0;
}

/** Adds the router's tracks of an SES to the `.kicad_pcb` it was routed from. */
function applyCommand(args: readonly string[]): number {
  const { flags, positionals } = readArgs(args, { ...OUTPUT, ...DRU, ...RULE_FLAGS });
  const [pcbPath, sesPath, ...extra] = positionals;
  const outPath = textFlag(flags, 'output');
  if (pcbPath === undefined || sesPath === undefined || extra.length > 0 || !outPath) {
    throw new UsageError('kicad apply takes a .kicad_pcb file and an SES file, and -o with the .kicad_pcb file to write');
  }
  const rules = kicadRules(flags);
  writeFileSync(outPath, applySesToKicadPcb(readFileSync(pcbPath, 'utf8'), readFileSync(sesPath, 'utf8'), rules));
  return 0;
}

/**
 * Exports a `.kicad_pcb`, routes it and writes it with the router's tracks, also if connections are missing.
 * Returns 0 iff none is, like `route`.
 */
async function routeCommand(args: readonly string[]): Promise<number> {
  const { flags, positionals } = readArgs(args, { ...OUTPUT, ...DRU, ...ROUTE_FLAGS });
  const [pcbPath, ...extra] = positionals;
  const outPath = textFlag(flags, 'output');
  if (pcbPath === undefined || extra.length > 0 || !outPath) throw new UsageError('kicad route takes one .kicad_pcb file, and -o with the .kicad_pcb file to write');
  const rules = kicadRules(flags);
  const options = autorouteOptions(flags, rules);
  const pcb = readFileSync(pcbPath, 'utf8');
  const dsn = exportBoard(pcb);
  if (dsn === undefined) return 2;
  const { ses, ...result } = await autoroute(dsn, options);
  writeFileSync(outPath, applySesToKicadPcb(pcb, ses, rules));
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

/** The DSN of a `.kicad_pcb`, after printing the diagnostics of the export. Undefined if it has an error. */
function exportBoard(pcb: string): string | undefined {
  const { dsn, diagnostics } = convertKicadPcb(pcb);
  printDiagnostics(diagnostics);
  return dsn;
}

/**
 * The rules of `kicad apply` and `kicad route`, in layers that `mergeRuleOptions` puts one over the other: KiCad's
 * defaults, those of the `--dru` file, those of the `--rules` file and those of the other rule flags.
 */
function kicadRules(flags: FlagValues): RuleOptions {
  const druPath = textFlag(flags, 'dru');
  return mergeRuleOptions(KICAD_DEFAULT_RULES, druPath === undefined ? undefined : druRules(druPath), ruleOptions(flags));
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
