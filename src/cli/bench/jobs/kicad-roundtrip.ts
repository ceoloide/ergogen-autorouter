import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Diagnostic, type RuleOptions, type Violation, autoroute, verifyDsn, verifySes } from '../../../index.js';
import { KICAD_DEFAULT_RULES, KicadPcbError, applySesToKicadPcb, convertKicadPcb, kicadDruToRuleOptions, kicadPcbToDsn, mergeRuleOptions } from '../../../kicad/index.js';
import { parseKicadPcb } from '../../../kicad/parse.js';
import { openCorpusFile } from '../corpus.js';
import { profileOf } from '../route.js';
import type { BoardJob } from '../runner.js';

export interface KicadRoundtripResult {
  /** The rules of all layers in one, which `autoroute`, `verifySes` and `applySesToKicadPcb` got. */
  readonly rules: RuleOptions;
  /** How many constraints of the board's `.kicad_dru` came to each outcome. Null if it was not read. */
  readonly dru: Readonly<Record<string, number>> | null;
  /** How often each warning of the export and of the DRU lowering occurs, by code. */
  readonly warnings: Readonly<Record<string, number>>;
  readonly status: 'complete' | 'partial';
  /** Of `verifySes` on the SES. */
  readonly unrouted: number;
  readonly routerIntroduced: number;
  /** Whether the routed board is the input with text inserted at the closing parenthesis of its root, and nothing else. */
  readonly intact: boolean;
  /** Pre-existing violations by kind, of `verifyDsn` on the export of the input and on that of the routed board. */
  readonly preExisting: Readonly<Record<string, number>>;
  readonly reexported: { readonly unrouted: number; readonly preExisting: Readonly<Record<string, number>> };
  /** Of the routed `.kicad_pcb`. */
  readonly sha256: string;
}

/**
 * Exports one `.kicad_pcb` (`dsnPath`, here a KiCad board), routes it, writes it with the router's tracks to
 * `outPath` and exports the result again. Arguments: `root`, the corpus directory; `outPath`; `dru`, whether to read
 * the board's `board.kicad_dru` if there is one; and `edgeClearance` and `holeClearance` in µm, if given. The rules
 * are layered by `mergeRuleOptions`: KiCad's defaults, the `rule_profile` of `board.json`, the `.kicad_dru`, the flags.
 */
export async function run({ board, dsnPath: pcbPath, args }: BoardJob): Promise<KicadRoundtripResult> {
  const root = String(args['root']);
  const boardFile = (name: string): string => join(root, 'boards', board, name);
  const druPath = boardFile('board.kicad_dru');
  const dru = args['dru'] === true && existsSync(druPath) ? kicadDruToRuleOptions(openCorpusFile([root], druPath)) : undefined;
  if (dru !== undefined && dru.options === undefined) throw new Error(`board.kicad_dru: ${dru.diagnostics.map(({ message }) => message).join('; ')}`);
  const { edgeClearance, holeClearance } = args;
  const rules = mergeRuleOptions(
    KICAD_DEFAULT_RULES,
    profileOf(JSON.parse(openCorpusFile([root], boardFile('board.json')))),
    dru?.options,
    {
      ...(edgeClearance === undefined ? {} : { edgeClearance: Number(edgeClearance) }),
      ...(holeClearance === undefined ? {} : { holeClearance: Number(holeClearance) }),
    },
  );

  const pcb = openCorpusFile([root], pcbPath);
  const exported = convertKicadPcb(pcb);
  if (exported.dsn === undefined) throw new KicadPcbError(exported.diagnostics);
  const { dsn } = exported;
  const { ses, status } = await autoroute(dsn, rules);
  const { unrouted, routerIntroduced } = verifySes(dsn, ses, rules);

  const outPath = String(args['outPath']);
  writeFileSync(outPath, applySesToKicadPcb(pcb, ses, rules));
  const routed = readFileSync(outPath, 'utf8');
  const k = parseKicadPcb(pcb).pcb?.rootEnd ?? -1;
  const reexported = verifyDsn(kicadPcbToDsn(routed), rules);
  return {
    rules,
    dru: dru === undefined ? null : countBy(dru.outcomes.map(({ outcome }) => outcome)),
    warnings: countBy(warningCodes([...exported.diagnostics, ...(dru?.diagnostics ?? [])])),
    status,
    unrouted,
    routerIntroduced: routerIntroduced.length,
    intact: k >= 0 && routed.length >= pcb.length && routed.startsWith(pcb.slice(0, k)) && routed.endsWith(pcb.slice(k)),
    preExisting: countBy(kinds(verifyDsn(dsn, rules).preExisting)),
    reexported: { unrouted: reexported.unrouted, preExisting: countBy(kinds(reexported.preExisting)) },
    sha256: createHash('sha256').update(routed).digest('hex'),
  };
}

const kinds = (violations: readonly Violation[]): string[] => violations.map(({ kind }) => kind);

const warningCodes = (diagnostics: readonly Diagnostic[]): string[] =>
  diagnostics.filter(({ severity }) => severity === 'warning').map(({ code }) => code);

function countBy(keys: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}
