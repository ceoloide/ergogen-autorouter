#!/usr/bin/env node
import { UsageError } from './args.js';
import { bench } from './bench/index.js';
import { verify } from './verify.js';

const USAGE = `usage:
  ergogen-autorouter verify <board.dsn> [<board.ses>] [--edge-clearance <µm>] [--hole-clearance <µm>] [--min-neck-width <µm>] [--json]
  ergogen-autorouter bench manifest [--check] --pcbench-dir <dir> --baseline <json>
  ergogen-autorouter bench parse --pcbench-dir <dir> --ergogen-bench-dir <dir>
  ergogen-autorouter bench calibrate [--write-ledger] --pcbench-dir <dir> --baseline <json>
  ergogen-autorouter bench access [--set <name>] --pcbench-dir <dir>
bench flags:
  --pcbench-dir <dir> (env PCBENCH_DIR)  --ergogen-bench-dir <dir> (env ERGOGEN_BENCH_DIR)
  --baseline <json> (env PCBENCH_BASELINE_JSON)
  --set <name>  --board <id> (repeatable)  --jobs <n>  --out <dir> (default bench-out)
exit codes: 0 clean or gate met, 1 not clean or gate missed, 2 usage or input error`;

async function main([command, ...args]: readonly string[]): Promise<number> {
  if (command === 'verify') return verify(args);
  if (command === 'bench') return bench(args);
  throw new UsageError(command === undefined ? 'a command is needed' : `unknown command "${command}"`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  if (error instanceof UsageError) console.error(USAGE);
  // Not 1, which a caller would read as a result.
  process.exitCode = 2;
}
