import { type ParseArgsConfig, parseArgs } from 'node:util';

/** The command line is wrong. The message goes to the user, followed by the usage text. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export type FlagConfig = NonNullable<ParseArgsConfig['options']>;
export type FlagValues = Readonly<Record<string, string | boolean | readonly (string | boolean)[] | undefined>>;

/** Reads `--flag value` pairs and positionals. Throws `UsageError` for an unknown flag or a missing value. */
export function readArgs(args: readonly string[], options: FlagConfig): { flags: FlagValues; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({ args: [...args], options, allowPositionals: true });
    return { flags: values, positionals };
  } catch (error) {
    throw error instanceof TypeError ? new UsageError(error.message) : error;
  }
}

/** The value of a flag of type `string` that may occur once. */
export function textFlag(flags: FlagValues, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

/** The value of a flag that takes a length in µm. */
export function lengthFlag(flags: FlagValues, name: string): number | undefined {
  const text = textFlag(flags, name);
  if (text !== undefined && !/^\d+(\.\d+)?$/.test(text)) throw new UsageError(`--${name} must be a length in µm, not "${text}"`);
  return text === undefined ? undefined : Number(text);
}
