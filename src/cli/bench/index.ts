import { mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { UsageError, readArgs, textFlag } from '../args.js';
import { accessCommand } from './access.js';
import { calibrateCommand } from './calibrate.js';
import { type BenchCommand, PATH_FLAGS } from './command.js';
import { kicadExportCommand } from './kicad-export.js';
import { kicadRoundtripCommand } from './kicad-roundtrip.js';
import { isSetName, manifestCommand } from './manifest.js';
import { parseCommand } from './parse.js';
import { routeCommand } from './route.js';

const COMMANDS: ReadonlyMap<string, BenchCommand> = new Map([
  ['manifest', manifestCommand],
  ['parse', parseCommand],
  ['calibrate', calibrateCommand],
  ['access', accessCommand],
  ['route', routeCommand],
  ['kicad-export', kicadExportCommand],
  ['kicad-roundtrip', kicadRoundtripCommand],
]);

/** Runs a bench command and writes its summary to `<out>/<command>[-<set>].json`. Returns 0 iff its gate is met. */
export async function bench([name = '', ...args]: readonly string[]): Promise<number> {
  const command = COMMANDS.get(name);
  if (command === undefined) throw new UsageError(`bench needs one of these commands: ${[...COMMANDS.keys()].join(', ')}`);
  const { flags, positionals } = readArgs(args, {
    ...Object.fromEntries(Object.keys(PATH_FLAGS).map((flag) => [flag, { type: 'string' } as const])),
    set: { type: 'string' },
    board: { type: 'string', multiple: true },
    jobs: { type: 'string' },
    out: { type: 'string' },
    ...command.flags,
  });
  if (positionals.length > 0) throw new UsageError(`unexpected "${positionals[0]}"`);
  const set = textFlag(flags, 'set');
  if (set !== undefined && !isSetName(set)) throw new UsageError(`there is no set "${set}"`);
  const jobs = textFlag(flags, 'jobs') ?? String(availableParallelism());
  if (!/^[1-9]\d*$/.test(jobs)) throw new UsageError(`--jobs must be a positive integer, not "${jobs}"`);
  const boards = Array.isArray(flags['board']) ? flags['board'].map(String) : [];
  const out = textFlag(flags, 'out') ?? 'bench-out';

  const { gateMet, lines, summary } = await command.run({ flags, set, boards, jobs: Number(jobs), out });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${name}${set === undefined ? '' : `-${set}`}.json`), `${JSON.stringify({ gateMet, ...summary }, null, 2)}\n`);
  for (const line of lines) console.log(line);
  console.log(`bench ${name}: gate ${gateMet ? 'met' : 'MISSED'}`);
  return gateMet ? 0 : 1;
}
