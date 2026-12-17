import { readFileSync, writeFileSync } from 'node:fs';
import { type AutorouteOptions, autoroute } from '../../index.js';
import { RULE_FLAGS, UsageError, countFlag, readArgs, ruleOptions, textFlag } from '../args.js';

/** Routes a DSN and writes the SES, also if connections are missing. Returns 0 iff none is. */
export async function route(args: readonly string[]): Promise<number> {
  const { flags, positionals } = readArgs(args, {
    output: { type: 'string', short: 'o' },
    seed: { type: 'string' },
    'max-passes': { type: 'string' },
    'effort-limit': { type: 'string' },
    'time-limit-ms': { type: 'string' },
    ...RULE_FLAGS,
    json: { type: 'boolean' },
  });
  const [dsnPath, ...extra] = positionals;
  const sesPath = textFlag(flags, 'output');
  if (dsnPath === undefined || extra.length > 0 || !sesPath) throw new UsageError('route takes one DSN file, and -o with the SES file to write');

  const seed = countFlag(flags, 'seed');
  const maxPasses = countFlag(flags, 'max-passes');
  const effortLimit = countFlag(flags, 'effort-limit');
  const timeLimitMs = countFlag(flags, 'time-limit-ms');
  const options: AutorouteOptions = {
    ...ruleOptions(flags),
    ...(seed === undefined ? {} : { seed }),
    ...(maxPasses === undefined ? {} : { maxPasses }),
    ...(effortLimit === undefined ? {} : { effortLimit }),
    ...(timeLimitMs === undefined ? {} : { timeLimitMs }),
  };

  const { ses, ...result } = await autoroute(readFileSync(dsnPath, 'utf8'), options);
  writeFileSync(sesPath, ses);
  if (flags['json'] === true) {
    console.log(JSON.stringify(result));
  } else {
    const { status, stoppedBy, report, diagnostics, stats } = result;
    for (const { severity, code, message } of diagnostics) console.error(`${severity} ${code}: ${message}`);
    console.log(`${status}, stopped by: ${stoppedBy}`);
    console.log(`unrouted connections: ${report.unrouted}`);
    console.log(`expanded nodes: ${stats.expansions}`);
  }
  return result.status === 'complete' ? 0 : 1;
}
