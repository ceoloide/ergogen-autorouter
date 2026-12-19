import type { Diagnostic, SourcePos } from '../dsn/diagnostics.js';
import { decimalToFine } from '../geom/units.js';
import type { RuleOptions } from '../model/rules.js';
import { type DruCondition, DruConditionError, parseDruCondition } from './dru-condition.js';
import { type DruConstraint, type DruOutcome, type DruRule, type DruValue, isLoweredType, lowerKicadDru } from './dru-lower.js';
import { type KList, readKicadSExpr } from './sexpr.js';

const SEVERITIES: readonly string[] = ['error', 'warning', 'ignore', 'exclusion'];
/** Units (100 nm) in one of each length unit; a number without a unit is in millimetres. */
const LENGTH_UNITS: ReadonlyMap<string, number> = new Map([
  ['', 10_000],
  ['mm', 10_000],
  ['um', 10],
  ['mil', 254],
  ['in', 254_000],
]);
const VALUE = /^([+-]?(?:\d+\.?\d*|\.\d+))([A-Za-zµ%]*)$/;

class DruSyntaxError extends Error {
  constructor(
    message: string,
    readonly pos: SourcePos,
  ) {
    super(message);
  }
}

const syntax = (message: string, pos: SourcePos): Diagnostic => ({ severity: 'error', code: 'dru-syntax', message, pos });

/** The one atom of `(head atom)`. */
function soleAtom(list: KList): string {
  const [item, extra] = list.items;
  if (item?.kind !== 'atom' || extra !== undefined) throw new DruSyntaxError(`"(${list.head}" takes exactly one value`, list.pos);
  return item.text;
}

/** A length is rounded up to a whole unit, so that a lowered minimum is never below the rule's. */
function value(list: KList, length: boolean): DruValue {
  const text = soleAtom(list);
  const match = VALUE.exec(text);
  if (match === null) throw new DruSyntaxError(`"${text}" is not a number`, list.pos);
  const [, number = '', unit = ''] = match;
  const perOne = LENGTH_UNITS.get(unit);
  if (perOne === undefined) {
    if (length) throw new DruSyntaxError(`"${text}" is not a length in mm, mil, in or um`, list.pos);
    return { text, units: null };
  }
  try {
    return { text, units: Math.ceil(decimalToFine(number, perOne)) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new DruSyntaxError(`"${text}" is out of range`, list.pos);
  }
}

function constraint(list: KList): DruConstraint {
  const [type, ...rest] = list.items;
  if (type?.kind !== 'atom' || type.quoted) throw new DruSyntaxError('a constraint must start with its type', list.pos);
  const bounds: { min?: DruValue; opt?: DruValue; max?: DruValue } = {};
  for (const item of rest) {
    if (item.kind !== 'list' || (item.head !== 'min' && item.head !== 'opt' && item.head !== 'max')) continue;
    if (bounds[item.head] !== undefined) throw new DruSyntaxError(`"${type.text}" has two "(${item.head}"`, item.pos);
    bounds[item.head] = value(item, isLoweredType(type.text));
  }
  return {
    type: type.text,
    ...(bounds.min === undefined ? {} : { min: bounds.min }),
    ...(bounds.max === undefined ? {} : { max: bounds.max }),
    pos: list.pos,
  };
}

function condition(list: KList): DruCondition | undefined {
  const text = soleAtom(list);
  if (text.trim() === '') return undefined;
  try {
    return parseDruCondition(text);
  } catch (error) {
    if (!(error instanceof DruConditionError)) throw error;
    throw new DruSyntaxError(`condition, at character ${error.offset + 1}: ${error.message}`, list.pos);
  }
}

function rule(list: KList): DruRule {
  const [name, ...clauses] = list.items;
  if (name?.kind !== 'atom') throw new DruSyntaxError('a rule must start with its name', list.pos);
  const once = new Set<string>();
  const constraints: DruConstraint[] = [];
  let layer: string | undefined;
  let severity: string | undefined;
  let when: DruCondition | undefined;
  for (const clause of clauses) {
    if (clause.kind !== 'list') throw new DruSyntaxError(`unexpected "${clause.text}" in rule "${name.text}"`, clause.pos);
    if (clause.head === 'constraint') {
      constraints.push(constraint(clause));
      continue;
    }
    if (once.has(clause.head)) throw new DruSyntaxError(`rule "${name.text}" has two "(${clause.head}"`, clause.pos);
    once.add(clause.head);
    if (clause.head === 'layer') layer = soleAtom(clause);
    else if (clause.head === 'condition') when = condition(clause);
    else if (clause.head === 'severity') {
      severity = soleAtom(clause);
      if (!SEVERITIES.includes(severity)) throw new DruSyntaxError(`unknown severity "${severity}"`, clause.pos);
    } else throw new DruSyntaxError(`unexpected "(${clause.head}" in rule "${name.text}"`, clause.pos);
  }
  if (constraints.length === 0) throw new DruSyntaxError(`rule "${name.text}" has no constraint`, list.pos);
  return {
    name: name.text,
    ...(layer === undefined ? {} : { layer }),
    ...(severity === undefined ? {} : { severity }),
    ...(when === undefined ? {} : { condition: when }),
    constraints,
    pos: list.pos,
  };
}

/**
 * Parses a `.kicad_dru`: `(version 1)`, then `(rule name (layer …)? (severity …)? (condition "…")? (constraint …)+)`
 * lists, with `#` comments. Never throws; `rules` is absent iff there is a `dru-syntax` error, which is then the only
 * diagnostic.
 */
export function parseKicadDru(text: string): { rules?: readonly DruRule[]; diagnostics: Diagnostic[] } {
  const { lists, diagnostics } = readKicadSExpr(text, { lineComment: '#' });
  if (lists === undefined) return { diagnostics: diagnostics.map(({ message, pos }) => syntax(message, pos ?? { line: 1, column: 1 })) };
  const rules: DruRule[] = [];
  let version = false;
  try {
    for (const list of lists) {
      if (list.head === 'rule') rules.push(rule(list));
      else if (list.head === 'version' && !version) {
        version = true;
        const given = soleAtom(list);
        if (given !== '1') throw new DruSyntaxError(`unsupported version "${given}"`, list.pos);
      } else throw new DruSyntaxError(`unexpected "(${list.head}"`, list.pos);
    }
  } catch (error) {
    if (!(error instanceof DruSyntaxError)) throw error;
    return { diagnostics: [syntax(error.message, error.pos)] };
  }
  return { rules, diagnostics: [] };
}

export type { DruOutcome };

/**
 * Lowers the text of a `.kicad_dru` to `RuleOptions`, conservatively and for every net class, with one outcome per
 * constraint (see `lowerKicadDru`). Never throws; `options` is absent iff there is a `dru-syntax` error.
 */
export function kicadDruToRuleOptions(druText: string): { options?: RuleOptions; outcomes: DruOutcome[]; diagnostics: Diagnostic[] } {
  const { rules, diagnostics } = parseKicadDru(druText);
  if (rules === undefined) return { outcomes: [], diagnostics };
  return lowerKicadDru(rules);
}
