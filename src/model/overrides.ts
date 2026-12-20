import type { Diagnostic } from '../dsn/diagnostics.js';
import { umToUnits } from '../geom/units.js';
import type { Board, NetClass, ViaPadstack } from './board.js';
import type { NetClassRule, RuleOptions } from './rules.js';
import { UNITS_PER_UM } from './unsupported.js';
import { viaDrill, viaPadstackName } from './via-name.js';

type Minimums = NonNullable<RuleOptions['minimums']>;
type ViaRule = NonNullable<NetClassRule['via']>;

const warning = (code: string, message: string): Diagnostic => ({ severity: 'warning', code, message });

/** The rule of a class by name. Not from the prototype, as a class may be called `constructor`. */
const ruleNamed = (rules: RuleOptions['netClasses'], name: string): NetClassRule | undefined =>
  rules !== undefined && Object.hasOwn(rules, name) ? rules[name] : undefined;

/**
 * The board with `allNetClasses`, `netClasses` and `minimums` in its classes and structure defaults: the same object if
 * none of them is set. A via that a class needs is the entry named by `viaPadstackName` if there is one, else appended,
 * so that the indices of the input vias stay valid, and the class then uses that via alone. The diagnostics are warnings.
 * Throws `RangeError` for a length that is not positive, a drill not below its diameter, or a via name that the board
 * already has for another diameter or for a via that is not through.
 */
export function applyRuleOverrides(board: Board, options: RuleOptions = {}): { board: Board; diagnostics: Diagnostic[] } {
  const { allNetClasses: all, netClasses, minimums } = options;
  if (all === undefined && netClasses === undefined && minimums === undefined) return { board, diagnostics: [] };
  checkOptions(options);

  const diagnostics: Diagnostic[] = [];
  const classNames = new Set(board.classes.map(({ name }) => name));
  for (const name of Object.keys(netClasses ?? {})) {
    if (!classNames.has(name)) diagnostics.push(warning('rule-class-unknown', `the board has no net class "${name}"`));
  }

  const floor = {
    width: unitsOf(minimums?.width),
    clearance: unitsOf(minimums?.clearance),
    viaDiameter: unitsOf(minimums?.viaDiameter),
    viaDrill: unitsOf(minimums?.viaDrill),
  } satisfies Record<keyof Minimums, number | undefined>;
  const floored = (value: number, by: number | undefined): number => (by === undefined ? value : Math.max(value, by));
  /** The value raised to its floor, with a warning if that changes it. */
  const raised = (owner: string, field: keyof Minimums, value: number): number => {
    const result = floored(value, floor[field]);
    if (result !== value) diagnostics.push(warning('rule-raised-to-minimum', `${owner}: ${field} ${toUm(value)} µm is raised to ${toUm(result)} µm`));
    return result;
  };

  const neck = unitsOf(options.minNeckWidth);
  if (neck !== undefined && floor.width !== undefined && neck < floor.width) {
    diagnostics.push(warning('rule-raised-to-minimum', `minNeckWidth ${toUm(neck)} µm is raised to the minimum width of ${toUm(floor.width)} µm`));
  }

  const vias: ViaPadstack[] = [...board.vias];
  const viaIds = new Map(vias.map(({ name }, id) => [name, id]));
  const viaOf = ({ name, via }: NetClass, given: ViaRule | undefined): number => {
    if (given === undefined && floor.viaDiameter === undefined && floor.viaDrill === undefined) return via;
    const own = board.vias[via];
    if (own === undefined) throw new RangeError(`net class "${name}" has no via`);
    const from = given === undefined ? { diameter: own.diameter, drill: viaDrill(own) } : { diameter: umToUnits(given.diameter), drill: umToUnits(given.drill) };
    if (from.drill === null) {
      diagnostics.push(warning('rule-via-drill-unknown', `net class "${name}" keeps via "${own.name}", whose drill is unknown, below the via minimums`));
      return via;
    }
    const owner = `net class "${name}"`;
    const diameter = raised(owner, 'viaDiameter', from.diameter);
    const drill = raised(owner, 'viaDrill', from.drill);
    if (drill >= diameter) throw new RangeError(`${owner}: the via drill of ${toUm(drill)} µm is not below its diameter of ${toUm(diameter)} µm`);
    if (given === undefined && diameter === from.diameter && drill === from.drill) return via;

    const padstack = viaPadstackName(board.layers.length, diameter, drill);
    const found = viaIds.get(padstack);
    if (found === undefined) {
      viaIds.set(padstack, vias.length);
      return vias.push({ name: padstack, diameter, layers: board.layers.map(({ id }) => id) }) - 1;
    }
    const existing = vias[found];
    if (existing?.diameter !== diameter || existing.layers.length !== board.layers.length) {
      throw new RangeError(`via "${padstack}" of the board is not a through via with a diameter of ${toUm(diameter)} µm`);
    }
    return found;
  };

  const classes = board.classes.map((netClass): NetClass => {
    const rule = ruleNamed(netClasses, netClass.name);
    const owner = `net class "${netClass.name}"`;
    const given = rule?.via ?? all?.via;
    const via = viaOf(netClass, given);
    return {
      ...netClass,
      width: raised(owner, 'width', unitsOf(rule?.width ?? all?.width) ?? netClass.width),
      clearance: raised(owner, 'clearance', unitsOf(rule?.clearance ?? all?.clearance) ?? netClass.clearance),
      ...(given === undefined && via === netClass.via ? {} : { via, vias: [via] }),
    };
  });
  const defaults: Board['defaults'] = {
    ...board.defaults,
    width: floored(unitsOf(all?.width) ?? board.defaults.width, floor.width),
    clearance: floored(unitsOf(all?.clearance) ?? board.defaults.clearance, floor.clearance),
  };
  return { board: { ...board, classes, vias, defaults }, diagnostics };
}

const unitsOf = (um: number | undefined): number | undefined => (um === undefined ? undefined : umToUnits(um));
const toUm = (units: number): number => units / UNITS_PER_UM;

function checkOptions({ allNetClasses, netClasses, minimums }: RuleOptions): void {
  const length = (path: string, um: number | undefined): void => {
    if (um !== undefined && !(Number.isFinite(um) && umToUnits(um) > 0)) throw new RangeError(`${path} must be a positive length in µm, not ${um}`);
  };
  const classRule = (path: string, rule: NetClassRule | undefined): void => {
    length(`${path}.width`, rule?.width);
    length(`${path}.clearance`, rule?.clearance);
    if (rule?.via === undefined) return;
    length(`${path}.via.diameter`, rule.via.diameter);
    length(`${path}.via.drill`, rule.via.drill);
    if (umToUnits(rule.via.drill) >= umToUnits(rule.via.diameter)) throw new RangeError(`${path}.via: the drill must be below the diameter`);
  };
  classRule('allNetClasses', allNetClasses);
  for (const [name, rule] of Object.entries(netClasses ?? {})) classRule(`netClasses["${name}"]`, rule);
  for (const field of ['width', 'clearance', 'viaDiameter', 'viaDrill'] as const) length(`minimums.${field}`, minimums?.[field]);
}

/** Copies the fields of `keys` that are set, those of `b` over those of `a`. */
function overlay<T extends object>(keys: readonly (keyof T)[], a: T | undefined, b: T | undefined): Partial<T> | undefined {
  if (a === undefined && b === undefined) return undefined;
  const merged: Partial<T> = {};
  for (const key of keys) {
    const value = b?.[key] ?? a?.[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

const REPLACED = [
  'edgeClearance',
  'holeClearance',
  'minNeckWidth',
  'creepageRules',
  'diffPairs',
  'lengthRules',
  'matchGroups',
  'allowStackedVias',
] as const satisfies readonly (keyof RuleOptions)[];
const CLASS_FIELDS = ['width', 'clearance', 'via'] as const satisfies readonly (keyof NetClassRule)[];
const MINIMUMS = ['width', 'clearance', 'viaDiameter', 'viaDrill'] as const satisfies readonly (keyof Minimums)[];

/**
 * The rules of several layers in one: a later layer wins, leaf by leaf. Scalars, a `via` pair and each list of rules
 * are replaced; `allNetClasses`, `minimums` and each class of `netClasses` merge field by field.
 */
export function mergeRuleOptions(...layers: readonly (RuleOptions | undefined)[]): RuleOptions {
  return layers.reduce<RuleOptions>((a, b) => {
    if (b === undefined) return a;
    const allNetClasses = overlay<NetClassRule>(CLASS_FIELDS, a.allNetClasses, b.allNetClasses);
    const minimums = overlay<Minimums>(MINIMUMS, a.minimums, b.minimums);
    const names = [...new Set([...Object.keys(a.netClasses ?? {}), ...Object.keys(b.netClasses ?? {})])];
    const netClasses = a.netClasses === undefined && b.netClasses === undefined ? undefined : Object.fromEntries(
      names.map((name) => [name, overlay<NetClassRule>(CLASS_FIELDS, ruleNamed(a.netClasses, name), ruleNamed(b.netClasses, name)) ?? {}]),
    );
    return {
      ...overlay<RuleOptions>(REPLACED, a, b),
      ...(allNetClasses === undefined ? {} : { allNetClasses }),
      ...(netClasses === undefined ? {} : { netClasses }),
      ...(minimums === undefined ? {} : { minimums }),
    };
  }, {});
}
