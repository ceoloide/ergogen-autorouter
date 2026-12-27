import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AutorouteOptions, type AutorouteResult, type RuleOptions, autoroute, createWorkerClient, verifySes } from '../../../index.js';
import { mergeRuleOptions } from '../../../kicad/index.js';
import { InProcessWorker } from '../../../worker/in-process.js';
import { openCorpusFile } from '../corpus.js';
import { boardDru, profileOf } from '../route.js';
import type { BoardJob } from '../runner.js';

export interface RouteResult {
  readonly status: AutorouteResult['status'];
  readonly stoppedBy: AutorouteResult['stoppedBy'];
  /** What `verifySes` counts in the SES file. */
  readonly unrouted: number;
  readonly routerIntroduced: number;
  /** The messages of the `internal-legality` diagnostics. */
  readonly internalLegality: readonly string[];
  readonly expansions: number;
  /** Of the SES file. */
  readonly sha256: string;
}

/**
 * The minimum track width, in µm, that KiCad gives a project without one. The DRC gate of ergogen-bench checks every
 * board in such a project, not in the board's own.
 */
const GATE_DEFAULTS: RuleOptions = { minimums: { width: 200 } };

/**
 * The rules that the DRC gate of ergogen-bench holds a board to, except for the flags: KiCad's default minimum, the
 * `rule_profile` of `board.json`, the board's `.kicad_dru`. The gate reads no other file, so neither does this.
 */
function gateRules(root: string, board: string): RuleOptions {
  const boardJson: unknown = JSON.parse(openCorpusFile([root], join(root, 'boards', board, 'board.json')));
  return mergeRuleOptions(GATE_DEFAULTS, profileOf(boardJson), boardDru(root, board, boardJson)?.options);
}

/**
 * Routes one DSN, writes the SES, and verifies the file. Arguments: `root`, the corpus directory; `ergogen`, whether
 * the board is of ergogen-bench, so that its `gateRules` apply; `sesPath`; `viaWorker`, whether to route through the
 * worker protocol; the rules `edgeClearance` and `holeClearance` in µm, over all others, and the limits `effortLimit`,
 * `maxPasses` and `maxLatticeNodes`, if they are not the default. There is no time limit but that of the job, so the
 * SES does not depend on the machine.
 */
export async function run({ board, dsnPath, args }: BoardJob): Promise<RouteResult> {
  const root = String(args['root']);
  const dsn = openCorpusFile([root], dsnPath);
  const flags: RuleOptions = {};
  for (const key of ['edgeClearance', 'holeClearance'] as const) {
    if (args[key] !== undefined) flags[key] = Number(args[key]);
  }
  const rules = mergeRuleOptions(args['ergogen'] === true ? gateRules(root, board) : undefined, flags);
  const options: AutorouteOptions = { ...rules };
  for (const key of ['effortLimit', 'maxPasses', 'maxLatticeNodes'] as const) {
    if (args[key] !== undefined) options[key] = Number(args[key]);
  }
  const route = args['viaWorker'] === true ? createWorkerClient(new InProcessWorker()).route : autoroute;
  const { ses, status, stoppedBy, diagnostics, stats } = await route(dsn, options);

  const sesPath = String(args['sesPath']);
  writeFileSync(sesPath, ses);
  const written = readFileSync(sesPath, 'utf8');
  const { unrouted, routerIntroduced } = verifySes(dsn, written, rules);
  return {
    status,
    stoppedBy,
    unrouted,
    routerIntroduced: routerIntroduced.length,
    internalLegality: diagnostics.filter(({ code }) => code === 'internal-legality').map(({ message }) => message),
    expansions: stats.expansions,
    sha256: createHash('sha256').update(written).digest('hex'),
  };
}
