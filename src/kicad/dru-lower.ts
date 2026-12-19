import type { Diagnostic, SourcePos } from '../dsn/diagnostics.js';
import type { RuleOptions } from '../model/rules.js';
import { UNITS_PER_UM } from '../model/unsupported.js';
import { DRU_ITEM_KINDS, type DruCondition, type DruItemKind, evaluateDruCondition } from './dru-condition.js';

/** A `min` or `max` value. `units` is a length in units, rounded up, or null for a value in another unit. */
export interface DruValue {
  readonly text: string;
  readonly units: number | null;
}

/** One `(constraint …)`. An `opt` value is dropped, as it sets no bound. */
export interface DruConstraint {
  readonly type: string;
  readonly min?: DruValue;
  readonly max?: DruValue;
  readonly pos: SourcePos;
}

export interface DruRule {
  readonly name: string;
  readonly layer?: string;
  readonly severity?: string;
  /** Absent: the rule applies to every item. */
  readonly condition?: DruCondition;
  readonly constraints: readonly DruConstraint[];
  readonly pos: SourcePos;
}

/**
 * What became of one constraint of one rule.
 * - `applied`: the model enforces at least its bound for every item or pair with a track or via.
 * - `partial`: lowered, but it may also apply where the model does not check.
 * - `not-enforced`: it may apply to a track or via and nothing is lowered.
 * - `input-only`: it cannot apply to a track or via.
 * - `ignored`: it sets no bound, or its type cannot involve a track or via.
 *
 * `approximated`: whether it applies to a track or via rests on a term of the condition that is not understood, or on
 * a `(layer …)` clause, which is taken to cover every layer.
 */
export interface DruOutcome {
  readonly rule: string;
  readonly constraint: string;
  readonly outcome: 'applied' | 'partial' | 'not-enforced' | 'input-only' | 'ignored';
  readonly approximated: boolean;
}

type Minimums = NonNullable<RuleOptions['minimums']>;
type Target = keyof Minimums | 'edgeClearance' | 'holeClearance';

/** One way the constraint may concern items of kinds `a` and `b` (null for a constraint on one item). */
interface Check {
  readonly a: DruItemKind;
  readonly b: DruItemKind | null;
  /** The check involves a track or a via. */
  readonly routed: boolean;
  /** The model checks it once the constraint is lowered. */
  readonly enforced: boolean;
}

interface ConstraintType {
  readonly target?: Target;
  readonly checks: readonly Check[];
  /** What is not checked when an unenforced check may apply; the type's name if absent. */
  readonly unchecked?: string;
}

const isRouted = (kind: DruItemKind): boolean => kind === 'track' || kind === 'via';
const HOLED: readonly DruItemKind[] = ['via', 'pad-pth', 'pad-npth'];

const onItem = (subjects: readonly DruItemKind[], enforced: readonly DruItemKind[]): Check[] =>
  subjects.map((a) => ({ a, b: null, routed: isRouted(a), enforced: enforced.includes(a) }));

const onPair = (subjects: readonly DruItemKind[], enforced: boolean): Check[] =>
  subjects.flatMap((a) => subjects.map((b) => ({ a, b, routed: isRouted(a) || isRouted(b), enforced })));

/** One check per hole in the pair: the model holds the clearance from an unplated hole to a track or via only. */
const holeChecks: Check[] = DRU_ITEM_KINDS.flatMap((a) =>
  DRU_ITEM_KINDS.flatMap((b) => {
    const holes: [owner: DruItemKind, copper: DruItemKind][] = [[a, b], [b, a]];
    return holes
      .filter(([owner]) => HOLED.includes(owner))
      .map(([owner, copper]) => ({ a, b, routed: isRouted(a) || isRouted(b), enforced: owner === 'pad-npth' && isRouted(copper) }));
  }),
);

/**
 * The constraint types the model knows, with the kinds of item each can concern. Clearance is held between every
 * pair of copper items, `edge_clearance` for tracks and vias, `hole_clearance` from unplated holes to tracks and vias.
 */
const TYPES: ReadonlyMap<string, ConstraintType> = new Map([
  ['clearance', { target: 'clearance', checks: onPair(DRU_ITEM_KINDS, true) }],
  ['track_width', { target: 'width', checks: onItem(['track'], ['track']) }],
  ['via_diameter', { target: 'viaDiameter', checks: onItem(['via'], ['via']) }],
  ['hole_size', { target: 'viaDrill', checks: onItem(HOLED, ['via']) }],
  ['edge_clearance', { target: 'edgeClearance', checks: onItem(DRU_ITEM_KINDS, ['track', 'via']) }],
  ['hole_clearance', { target: 'holeClearance', checks: holeChecks, unchecked: 'hole_clearance to the holes of plated pads and vias' }],
  ['annular_width', { checks: onItem(['via', 'pad-pth'], []) }],
  ['hole_to_hole', { checks: onPair(HOLED, false) }],
] satisfies [string, ConstraintType][]);

/** Every other type is taken to concern any pair of items, and is not checked. */
const OTHER_TYPE: ConstraintType = { checks: onPair(DRU_ITEM_KINDS, false) };

/**
 * Types that cannot involve a track or via, from KiCad 10's custom rules documentation: silkscreen, courtyard, text,
 * solder mask and paste, zone connection and thermal relief.
 */
const IGNORED_TYPES: ReadonlySet<string> = new Set([
  'silk_clearance',
  'courtyard_clearance',
  'text_height',
  'text_thickness',
  'solder_mask_expansion',
  'solder_paste_abs_margin',
  'solder_paste_rel_margin',
  'bridged_mask',
  'zone_connection',
  'thermal_relief_gap',
  'thermal_spoke_width',
  'min_resolved_spokes',
]);

/** Whether the values of a constraint type must be lengths, because it may be lowered. */
export const isLoweredType = (type: string): boolean => TYPES.get(type)?.target !== undefined;

const warning = (message: string, pos: SourcePos): Diagnostic => ({ severity: 'warning', code: 'dru-not-enforced', message, pos });

/**
 * Lowers rules through one table, taking the largest bound per target: `clearance` → `minimums.clearance`,
 * `track_width` → `minimums.width`, `via_diameter` → `minimums.viaDiameter`, `hole_size` of vias →
 * `minimums.viaDrill`, `edge_clearance` → `edgeClearance`, `hole_clearance` of unplated holes → `holeClearance`.
 * Rules are global: a condition only decides whether a constraint may apply to a track or via. Gives one outcome per
 * constraint, in order, and one `dru-not-enforced` warning per `partial` or `not-enforced` outcome.
 */
export function lowerKicadDru(rules: readonly DruRule[]): { options: RuleOptions; outcomes: DruOutcome[]; diagnostics: Diagnostic[] } {
  const bounds = new Map<Target, number>();
  const outcomes: DruOutcome[] = [];
  const diagnostics: Diagnostic[] = [];

  for (const rule of rules) {
    for (const constraint of rule.constraints) {
      const { type, min, max } = constraint;
      const outcome = (kind: DruOutcome['outcome'], approximated = false): void => {
        outcomes.push({ rule: rule.name, constraint: type, outcome: kind, approximated });
      };
      if ((min === undefined && max === undefined) || IGNORED_TYPES.has(type)) {
        outcome('ignored');
        continue;
      }

      const spec = TYPES.get(type) ?? OTHER_TYPE;
      let touched = false;
      let guessed = false;
      let enforced = false;
      let unenforced = false;
      for (const { a, b, routed, enforced: checked } of spec.checks) {
        if (!routed) continue;
        const truth = rule.condition === undefined ? 'yes' : evaluateDruCondition(rule.condition, a, b);
        if (truth === 'no') continue;
        touched = true;
        guessed ||= truth === 'maybe';
        if (checked) enforced = true;
        else unenforced = true;
      }
      if (!touched) {
        outcome('input-only');
        continue;
      }

      const { target } = spec;
      const lowered = target !== undefined && min !== undefined && enforced;
      if (lowered && min.units !== null && min.units > 0) bounds.set(target, Math.max(bounds.get(target) ?? 0, min.units));
      const notChecked = [
        ...(unenforced ? [spec.unchecked ?? type] : []),
        ...(target !== undefined && max !== undefined ? [`the max of ${type}`] : []),
      ];
      outcome(lowered ? (notChecked.length === 0 ? 'applied' : 'partial') : 'not-enforced', guessed || rule.layer !== undefined);
      if (notChecked.length > 0) {
        const verb = notChecked.length === 1 ? 'is' : 'are';
        diagnostics.push(warning(`rule "${rule.name}": ${notChecked.join(' and ')} ${verb} not checked`, constraint.pos));
      }
    }
  }

  const um = (target: Target): number | undefined => {
    const units = bounds.get(target);
    return units === undefined ? undefined : units / UNITS_PER_UM;
  };
  const options: RuleOptions = {};
  const edgeClearance = um('edgeClearance');
  const holeClearance = um('holeClearance');
  if (edgeClearance !== undefined) options.edgeClearance = edgeClearance;
  if (holeClearance !== undefined) options.holeClearance = holeClearance;
  const minimums: Minimums = {};
  for (const key of ['width', 'clearance', 'viaDiameter', 'viaDrill'] as const) {
    const value = um(key);
    if (value !== undefined) minimums[key] = value;
  }
  if (Object.keys(minimums).length > 0) options.minimums = minimums;
  return { options, outcomes, diagnostics };
}
