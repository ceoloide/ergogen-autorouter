import { readFileSync, writeFileSync } from 'node:fs';
import { type AutorouteOptions, type AutorouteResult, type RuleOptions, autoroute } from '../../index.js';
import { type FlagConfig, type FlagValues, RULE_FLAGS, UsageError, countFlag, readArgs, ruleOptions, textFlag } from '../args.js';

/** The flags of `route`, but for `-o`. `kicad route` takes them too. */
export const ROUTE_FLAGS = {
  seed: { type: 'string' },
  'max-passes': { type: 'string' },
  'effort-limit': { type: 'string' },
  'max-lattice-nodes': { type: 'string' },
  'time-limit-ms': { type: 'string' },
  'layer-direction': { type: 'string', multiple: true },
  ...RULE_FLAGS,
  json: { type: 'boolean' },
} as const satisfies FlagConfig;

/** The value of a flag that takes an integer of at least 1. */
export function positiveFlag(flags: FlagValues, name: string): number | undefined {
  const text = textFlag(flags, name);
  if (text !== undefined && !/^[1-9]\d*$/.test(text)) throw new UsageError(`--${name} must be a positive whole number, not "${text}"`);
  return text === undefined ? undefined : Number(text);
}

/** Routes a DSN and writes the SES, also if connections are missing. Returns 0 iff none is. */
export async function route(args: readonly string[]): Promise<number> {
  const { flags, positionals } = readArgs(args, { output: { type: 'string', short: 'o' }, ...ROUTE_FLAGS });
  const [dsnPath, ...extra] = positionals;
  const sesPath = textFlag(flags, 'output');
  if (dsnPath === undefined || extra.length > 0 || !sesPath) throw new UsageError('route takes one DSN file, and -o with the SES file to write');

  const options = autorouteOptions(flags, ruleOptions(flags));
  const { ses, ...result } = await autoroute(readFileSync(dsnPath, 'utf8'), options);
  writeFileSync(sesPath, ses);
  return printResult(result, flags);
}

/** `rules` with the options of the other flags of `ROUTE_FLAGS`. */
export function autorouteOptions(flags: FlagValues, rules: RuleOptions): AutorouteOptions {
  const seed = countFlag(flags, 'seed');
  const maxPasses = countFlag(flags, 'max-passes');
  const effortLimit = countFlag(flags, 'effort-limit');
  const maxLatticeNodes = positiveFlag(flags, 'max-lattice-nodes');
  const timeLimitMs = countFlag(flags, 'time-limit-ms');
  const layerDirections = layerDirectionsOf(flags['layer-direction']);
  return {
    ...rules,
    ...(seed === undefined ? {} : { seed }),
    ...(maxPasses === undefined ? {} : { maxPasses }),
    ...(effortLimit === undefined ? {} : { effortLimit }),
    ...(maxLatticeNodes === undefined ? {} : { maxLatticeNodes }),
    ...(timeLimitMs === undefined ? {} : { timeLimitMs }),
    ...(layerDirections === undefined ? {} : { layerDirections }),
  };
}

/** Prints the result of `autoroute` but its SES, as JSON with `--json`. Returns 0 iff it is complete. */
export function printResult(result: Omit<AutorouteResult, 'ses'>, flags: FlagValues): number {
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

/** The values of `--layer-direction <layer>=<horizontal|vertical>`. The last one for a layer counts. */
function layerDirectionsOf(values: FlagValues[string]): AutorouteOptions['layerDirections'] {
  if (!Array.isArray(values)) return undefined;
  const directions: Record<string, 'horizontal' | 'vertical'> = {};
  for (const value of values) {
    const match = typeof value === 'string' ? /^(.+)=(horizontal|vertical)$/.exec(value) : null;
    const [, layer, axis] = match ?? [];
    if (layer === undefined || (axis !== 'horizontal' && axis !== 'vertical')) {
      throw new UsageError(`--layer-direction must be <layer>=horizontal or <layer>=vertical, not "${String(value)}"`);
    }
    directions[layer] = axis;
  }
  return directions;
}
