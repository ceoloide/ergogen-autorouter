import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { type AutorouteOptions, type AutorouteResult, type RuleOptions, autoroute, createWorkerClient, verifySes } from '../../../index.js';
import { InProcessWorker } from '../../../worker/in-process.js';
import { openCorpusFile } from '../corpus.js';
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
 * Routes one DSN, writes the SES, and verifies the file. Arguments: `root`, the corpus directory; `sesPath`;
 * `viaWorker`, whether to route through the worker protocol; the rules `edgeClearance` and `holeClearance` in µm, and
 * the limits `effortLimit`, `maxPasses` and `maxLatticeNodes`, if they are not the default. There is no time limit but
 * that of the job, so the SES does not depend on the machine.
 */
export async function run({ dsnPath, args }: BoardJob): Promise<RouteResult> {
  const dsn = openCorpusFile([String(args['root'])], dsnPath);
  const rules: RuleOptions = {};
  for (const key of ['edgeClearance', 'holeClearance'] as const) {
    if (args[key] !== undefined) rules[key] = Number(args[key]);
  }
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
