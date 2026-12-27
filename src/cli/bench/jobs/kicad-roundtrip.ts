import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Diagnostic, type RuleOptions, type Violation, autoroute, verifyDsn, verifySes } from '../../../index.js';
import { convertBoard } from '../../../kicad/export.js';
import { applySesToBoard } from '../../../kicad/import.js';
import { KICAD_DEFAULT_RULES, KicadPcbError, kicadDruToRuleOptions, kicadPcbToDsn, mergeRuleOptions } from '../../../kicad/index.js';
import { openCorpusFile } from '../corpus.js';
import { declaredFile, profileOf } from '../route.js';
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
 * the board's `.kicad_dru` (`files.rules` in `board.json`, or `board.kicad_dru`) if there is one; and `edgeClearance`
 * and `holeClearance` in µm, if given. If the board has a project file (`files.project` in `board.json`, or
 * `unrouted.kicad_pro`), its net classes and board rules are applied. The rules are layered by `mergeRuleOptions`:
 * KiCad's defaults, the `rule_profile` of `board.json`, the `.kicad_pro`, the `.kicad_dru`, the flags.
 */
export async function run({ board, dsnPath: pcbPath, args }: BoardJob): Promise<KicadRoundtripResult> {
  const root = String(args['root']);
  const boardFile = (name: string): string => join(root, 'boards', board, name);
  const boardJson: unknown = JSON.parse(openCorpusFile([root], boardFile('board.json')));

  const declaredDru = declaredFile(boardJson, 'rules');
  const druFile = declaredDru ?? 'board.kicad_dru';
  const druPath = boardFile(druFile);
  const dru = args['dru'] === true && (declaredDru !== undefined || existsSync(druPath)) ? kicadDruToRuleOptions(openCorpusFile([root], druPath)) : undefined;
  if (dru !== undefined && dru.options === undefined) throw new Error(`${druFile}: ${dru.diagnostics.map(({ message }) => message).join('; ')}`);

  const declaredProject = declaredFile(boardJson, 'project');
  const projectPath = boardFile(declaredProject ?? 'unrouted.kicad_pro');
  const project = declaredProject !== undefined || existsSync(projectPath) ? openCorpusFile([root], projectPath) : undefined;
  const conversion = project === undefined ? undefined : { project };

  const pcb = openCorpusFile([root], pcbPath);
  const converted = convertBoard(pcb, conversion);
  if (converted.board === undefined) throw new KicadPcbError(converted.diagnostics);

  const { edgeClearance, holeClearance } = args;
  const rules = mergeRuleOptions(
    KICAD_DEFAULT_RULES,
    profileOf(boardJson),
    converted.board.boardRules,
    dru?.options,
    {
      ...(edgeClearance === undefined ? {} : { edgeClearance: Number(edgeClearance) }),
      ...(holeClearance === undefined ? {} : { holeClearance: Number(holeClearance) }),
    },
  );

  const { dsn } = converted.board;
  const { ses, status } = await autoroute(dsn, rules);
  const { unrouted, routerIntroduced } = verifySes(dsn, ses, rules);

  const outPath = String(args['outPath']);
  writeFileSync(outPath, applySesToBoard(converted.board, ses, rules));
  const routed = readFileSync(outPath, 'utf8');
  const k = converted.board.pcb.rootEnd;
  const reexported = verifyDsn(kicadPcbToDsn(routed, conversion), rules);
  return {
    rules,
    dru: dru === undefined ? null : countBy(dru.outcomes.map(({ outcome }) => outcome)),
    warnings: countBy(warningCodes([...converted.diagnostics, ...(dru?.diagnostics ?? [])])),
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
