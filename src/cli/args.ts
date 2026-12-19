import { readFileSync } from 'node:fs';
import { type ParseArgsConfig, parseArgs } from 'node:util';
import type { NetClassRule, RuleOptions } from '../index.js';
import { mergeRuleOptions } from '../model/overrides.js';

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

/** The value of a flag that takes an integer of at least 0. */
export function countFlag(flags: FlagValues, name: string): number | undefined {
  const text = textFlag(flags, name);
  if (text !== undefined && !/^\d+$/.test(text)) throw new UsageError(`--${name} must be a whole number, not "${text}"`);
  return text === undefined ? undefined : Number(text);
}

/** The flags that `ruleOptions` reads. */
export const RULE_FLAGS = {
  rules: { type: 'string' },
  'edge-clearance': { type: 'string' },
  'hole-clearance': { type: 'string' },
  'min-neck-width': { type: 'string' },
} as const satisfies FlagConfig;

/** The rules that the flags set: those of the `--rules` file, and over them those of the other flags. */
export function ruleOptions(flags: FlagValues): RuleOptions {
  const file = textFlag(flags, 'rules');
  const edgeClearance = lengthFlag(flags, 'edge-clearance');
  const holeClearance = lengthFlag(flags, 'hole-clearance');
  const minNeckWidth = lengthFlag(flags, 'min-neck-width');
  return mergeRuleOptions(file === undefined ? undefined : readRules(file), {
    ...(edgeClearance === undefined ? {} : { edgeClearance }),
    ...(holeClearance === undefined ? {} : { holeClearance }),
    ...(minNeckWidth === undefined ? {} : { minNeckWidth }),
  });
}

/** The `RuleOptions` of a JSON file. Throws `UsageError` for a field that `RuleOptions` does not have, or that is not a length. */
export function readRules(path: string): RuleOptions {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw error instanceof SyntaxError ? new UsageError(`--rules ${path} is not JSON: ${error.message}`) : error;
  }
  const minimumFields = ['width', 'clearance', 'viaDiameter', 'viaDrill'] as const;
  const fields = fieldsOf(json, 'the rules file', ['edgeClearance', 'holeClearance', 'minNeckWidth', 'allNetClasses', 'netClasses', 'minimums']);
  const { allNetClasses, netClasses, minimums } = fields;
  const classes = netClasses === undefined ? undefined : Object.entries(fieldsOf(netClasses, 'netClasses'));
  return {
    ...lengthsIn(fields, '', ['edgeClearance', 'holeClearance', 'minNeckWidth']),
    ...(allNetClasses === undefined ? {} : { allNetClasses: classRuleOf(allNetClasses, 'allNetClasses') }),
    ...(classes === undefined ? {} : { netClasses: Object.fromEntries(classes.map(([name, rule]) => [name, classRuleOf(rule, `netClasses["${name}"]`)])) }),
    ...(minimums === undefined ? {} : { minimums: lengthsIn(fieldsOf(minimums, 'minimums', minimumFields), 'minimums.', minimumFields) }),
  };
}

type JsonObject = Readonly<Record<string, unknown>>;

/** The fields of a JSON object, all of them among `known` if it is given. */
function fieldsOf(value: unknown, path: string, known?: readonly string[]): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new UsageError(`${path} must be an object`);
  const fields: JsonObject = Object.fromEntries(Object.entries(value));
  const other = Object.keys(fields).find((field) => known !== undefined && !known.includes(field));
  if (other !== undefined) throw new UsageError(`${path} has no field "${other}"`);
  return fields;
}

/** The fields of `keys` that are set, each a length as `--edge-clearance` takes it. `prefix` is the path of `fields`, for the message. */
function lengthsIn<K extends string>(fields: JsonObject, prefix: string, keys: readonly K[]): { [P in K]?: number } {
  const lengths: { [P in K]?: number } = {};
  for (const key of keys) {
    const value = fields[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new UsageError(`${prefix}${key} must be a length in µm, not ${JSON.stringify(value)}`);
    lengths[key] = value;
  }
  return lengths;
}

function classRuleOf(value: unknown, path: string): NetClassRule {
  const fields = fieldsOf(value, path, ['width', 'clearance', 'via']);
  const pair = fields['via'] === undefined ? undefined : lengthsIn(fieldsOf(fields['via'], `${path}.via`, ['diameter', 'drill']), `${path}.via.`, ['diameter', 'drill']);
  const via = pair?.diameter === undefined || pair.drill === undefined ? undefined : { diameter: pair.diameter, drill: pair.drill };
  if (pair !== undefined && via === undefined) throw new UsageError(`${path}.via needs a diameter and a drill`);
  return { ...lengthsIn(fields, `${path}.`, ['width', 'clearance']), ...(via === undefined ? {} : { via }) };
}
