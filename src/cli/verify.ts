import { readFileSync } from 'node:fs';
import { type RuleOptions, type Violation, verifyDsn, verifySes } from '../index.js';
import { UsageError, lengthFlag, readArgs } from './args.js';

/** Verifies a DSN, or an SES with its DSN. Returns 0 iff nothing is unrouted and no violation is router-introduced. */
export function verify(args: readonly string[]): number {
  const { flags, positionals } = readArgs(args, {
    'edge-clearance': { type: 'string' },
    'hole-clearance': { type: 'string' },
    'min-neck-width': { type: 'string' },
    json: { type: 'boolean' },
  });
  const [dsnPath, sesPath, ...extra] = positionals;
  if (dsnPath === undefined || extra.length > 0) throw new UsageError('verify takes a DSN file and at most one SES file');

  const edgeClearance = lengthFlag(flags, 'edge-clearance');
  const holeClearance = lengthFlag(flags, 'hole-clearance');
  const minNeckWidth = lengthFlag(flags, 'min-neck-width');
  const options: RuleOptions = {
    ...(edgeClearance === undefined ? {} : { edgeClearance }),
    ...(holeClearance === undefined ? {} : { holeClearance }),
    ...(minNeckWidth === undefined ? {} : { minNeckWidth }),
  };

  const dsn = readFileSync(dsnPath, 'utf8');
  const report = sesPath === undefined ? verifyDsn(dsn, options) : verifySes(dsn, readFileSync(sesPath, 'utf8'), options);
  if (flags['json'] === true) {
    console.log(JSON.stringify(report));
  } else {
    const incomplete = report.nets.filter(({ unrouted }) => unrouted > 0).length;
    console.log(`unrouted connections: ${report.unrouted}${incomplete === 0 ? '' : ` on ${incomplete} nets`}`);
    console.log(`router-introduced violations: ${countByKind(report.routerIntroduced)}`);
    console.log(`pre-existing violations: ${countByKind(report.preExisting)}`);
  }
  return report.unrouted === 0 && report.routerIntroduced.length === 0 ? 0 : 1;
}

/** Such as `3 (clearance 2, short 1)`. */
function countByKind(violations: readonly Violation[]): string {
  const counts = new Map<string, number>();
  for (const { kind } of violations) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const kinds = [...counts].map(([kind, count]) => `${kind} ${count}`).join(', ');
  return kinds === '' ? '0' : `${violations.length} (${kinds})`;
}
