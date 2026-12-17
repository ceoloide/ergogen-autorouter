import { UsageError, type FlagConfig, type FlagValues, textFlag } from '../args.js';
import type { SetName } from './manifest.js';

/** The corpus locations: the name of the flag, and the environment variable that stands in for it. */
export const PATH_FLAGS = {
  'pcbench-dir': 'PCBENCH_DIR',
  'ergogen-bench-dir': 'ERGOGEN_BENCH_DIR',
  baseline: 'PCBENCH_BASELINE_JSON',
} as const;

export interface BenchArgs {
  /** All flags as given, also those of `BenchCommand.flags`. */
  readonly flags: FlagValues;
  readonly set: SetName | undefined;
  /** The boards to which `--board` restricts the run. Empty without it. */
  readonly boards: readonly string[];
  readonly jobs: number;
  /** The output directory, which may not exist yet. */
  readonly out: string;
}

export interface BenchResult {
  readonly gateMet: boolean;
  /** For the user. */
  readonly lines: readonly string[];
  /** Written to the output directory as JSON. Holds nothing that depends on timing, but for the seconds in that of `route`. */
  readonly summary: object;
}

export interface BenchCommand {
  /** The flags that only this command has. */
  readonly flags: FlagConfig;
  run(args: BenchArgs): Promise<BenchResult> | BenchResult;
}

/** Throws `UsageError` if neither the flag nor its environment variable is given. */
export function corpusPath({ flags }: BenchArgs, name: keyof typeof PATH_FLAGS): string {
  const variable = PATH_FLAGS[name];
  const path = textFlag(flags, name) || process.env[variable];
  if (!path) throw new UsageError(`--${name} or ${variable} is needed`);
  return path;
}
