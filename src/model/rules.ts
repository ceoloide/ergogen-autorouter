import { umToUnits } from '../geom/units.js';
import type { Board, LayerId, NetClass, NetId } from './board.js';

/** The rules of a net class, in µm. Each given field replaces the value of the DSN. */
export interface NetClassRule {
  width?: number;
  clearance?: number;
  /** A through via. Its padstack is named `Via[0-<n-1>]_<diameter>:<drill>_um`. */
  via?: { diameter: number; drill: number };
}

/** Overrides in µm. */
export interface RuleOptions {
  /** To the outline and to cutouts. Default: the clearance of the net's class. */
  edgeClearance?: number;
  /** To unplated holes. Default: the clearance of the net's class. */
  holeClearance?: number;
  /** The narrowest wire that may leave a pad. Default: 100 µm, or the width of the net's class if that is less. */
  minNeckWidth?: number;
  /** For every class, and for copper without a net. */
  allNetClasses?: NetClassRule;
  /** By DSN class name. Wins over `allNetClasses` field by field. */
  netClasses?: Readonly<Record<string, NetClassRule>>;
  /**
   * Floors under the rules of every class, given or from the DSN. `width` also floors `minNeckWidth`. The drill of a
   * via from the DSN is only known if its padstack name carries it.
   */
  minimums?: { width?: number; clearance?: number; viaDiameter?: number; viaDrill?: number };
  /** Creepage distances between groups of nets. Default: none. */
  creepageRules?: readonly CreepageRule[];
  /** Nets routed as coupled pairs. Default: none. */
  diffPairs?: readonly DiffPairRule[];
  /** Bounds on the lengths of nets, which the router meets by lengthening wires where there is room. Default: none. */
  lengthRules?: readonly LengthRule[];
  /** Nets whose lengths the router equalises by lengthening wires where there is room. Default: none. */
  matchGroups?: readonly MatchGroupRule[];
  /** Whether two vias whose spans share no layer may stand at one point. Default: true. */
  allowStackedVias?: boolean;
}

/** Copper of `netsA` and copper of `netsB` keep `clearanceUm` apart over the board surface, around slots. */
export interface CreepageRule {
  readonly netsA: readonly string[];
  readonly netsB: readonly string[];
  readonly clearanceUm: number;
  /** Only on the front and back layers. Default: true. */
  readonly outerLayersOnly?: boolean;
}

/** Two nets routed as a coupled pair. */
export interface DiffPairRule {
  readonly name?: string;
  readonly positive: string;
  readonly negative: string;
  /** The copper gap between the coupled wires. */
  readonly gapUm: number;
  /** The width of the wires of both nets. Default: that of each net's class. */
  readonly widthUm?: number;
  readonly maxUncoupledLengthUm?: number;
  /** The largest difference of the lengths of the two nets. */
  readonly maxSkewUm?: number;
}

/** Bounds on the routed length of a net, between `fromPin` and `toPin` where given, else between its farthest pads. */
export interface LengthRule {
  readonly net: string;
  readonly minUm?: number;
  readonly maxUm?: number;
  readonly fromPin?: { readonly ref: string; readonly pin: string };
  readonly toPin?: { readonly ref: string; readonly pin: string };
}

/** Nets whose lengths are within `toleranceUm` of `targetUm`, or of the longest of them. */
export interface MatchGroupRule {
  readonly name: string;
  readonly nets: readonly string[];
  readonly toleranceUm: number;
  readonly targetUm?: number;
}

/** A `CreepageRule` in units, by net id. */
export interface ResolvedCreepageRule {
  readonly netsA: ReadonlySet<NetId>;
  readonly netsB: ReadonlySet<NetId>;
  readonly clearance: number;
  readonly outerLayersOnly: boolean;
}

/** A `DiffPairRule` in units, by net id. A missing bound is null. */
export interface ResolvedDiffPair {
  readonly name: string | null;
  readonly positive: NetId;
  readonly negative: NetId;
  readonly gap: number;
  readonly width: number | null;
  readonly maxUncoupledLength: number | null;
  readonly maxSkew: number | null;
}

/** A `LengthRule` in units, by net id, with its pins as indices into `Board.pads`. A missing bound is null. */
export interface ResolvedLengthRule {
  readonly net: NetId;
  readonly min: number | null;
  readonly max: number | null;
  readonly fromPad: number | null;
  readonly toPad: number | null;
}

/** A `MatchGroupRule` in units, by net id. */
export interface ResolvedMatchGroup {
  readonly name: string;
  readonly nets: readonly NetId[];
  readonly tolerance: number;
  readonly target: number | null;
}

export type ClearanceItem =
  | { readonly kind: 'pad'; readonly net: NetId | null; readonly smd: boolean }
  | { readonly kind: 'wire' | 'via'; readonly net: NetId | null };

/** The rules of a board. Every result is in units; the net `null` takes the structure defaults. */
export interface Rules {
  /** The clearance between two items of different nets. */
  required(a: ClearanceItem, b: ClearanceItem): number;
  edgeClearance(net: NetId | null): number;
  holeClearance(net: NetId | null): number;
  minNeckWidth(net: NetId): number;
  /** The width of the class, or of the differential pair of the net if that sets one. */
  wireWidth(net: NetId): number;
  viaDiameter(net: NetId): number;
  /** The creepage distance between two items of different nets on the layer: the largest rule that applies, or 0. */
  creepageRequired(a: ClearanceItem, b: ClearanceItem, layer: LayerId): number;
  readonly allowStackedVias: boolean;
  readonly creepageRules: readonly ResolvedCreepageRule[];
  readonly diffPairs: readonly ResolvedDiffPair[];
  readonly lengthRules: readonly ResolvedLengthRule[];
  readonly matchGroups: readonly ResolvedMatchGroup[];
}

const DEFAULT_MIN_NECK_WIDTH_UM = 100;

const isSmdPad = (item: ClearanceItem): boolean => item.kind === 'pad' && item.smd;

/**
 * The one lookup of clearances and widths, for router and verifier alike. Throws `RangeError` if an advanced rule names
 * a net or pin that the board does not have, gives a length that is negative or a width that is not positive, or puts
 * a net into two differential pairs or into both sides of one.
 */
export function resolveRules(board: Board, options: RuleOptions = {}): Rules {
  const { clearance: defaultClearance, smdSmdClearance } = board.defaults;
  const classOf = (net: NetId): NetClass => {
    const found = board.classes[board.nets[net]?.classId ?? -1];
    if (found === undefined) throw new RangeError(`the board has no net ${net}, or the net has no class`);
    return found;
  };
  const clearanceOf = (net: NetId | null): number => (net === null ? defaultClearance : classOf(net).clearance);
  const override = (um: number | undefined): number | undefined => (um === undefined ? undefined : umToUnits(um));
  const edge = override(options.edgeClearance);
  const hole = override(options.holeClearance);
  const neck = override(options.minNeckWidth);
  const neckFloor = override(options.minimums?.width);
  const neckOf = (net: NetId): number => neck ?? Math.min(umToUnits(DEFAULT_MIN_NECK_WIDTH_UM), classOf(net).width);
  const { creepageRules, diffPairs, lengthRules, matchGroups, pairWidths } = resolveAdvanced(board, options);
  const outer = (layer: LayerId): boolean => layer === 0 || layer === board.layers.length - 1;

  return {
    required: (a, b) =>
      smdSmdClearance !== null && isSmdPad(a) && isSmdPad(b)
        ? smdSmdClearance
        : Math.max(clearanceOf(a.net), clearanceOf(b.net)),
    edgeClearance: (net) => edge ?? clearanceOf(net),
    holeClearance: (net) => hole ?? clearanceOf(net),
    minNeckWidth: (net) => (neckFloor === undefined ? neckOf(net) : Math.max(neckFloor, neckOf(net))),
    wireWidth: (net) => pairWidths.get(net) ?? classOf(net).width,
    viaDiameter: (net) => {
      const via = board.vias[classOf(net).via];
      if (via === undefined) throw new RangeError(`the class of net ${net} has no via`);
      return via.diameter;
    },
    creepageRequired: (a, b, layer) => {
      let required = 0;
      if (a.net === null || b.net === null || a.net === b.net) return required;
      for (const { netsA, netsB, clearance, outerLayersOnly } of creepageRules) {
        if (outerLayersOnly && !outer(layer)) continue;
        if ((netsA.has(a.net) && netsB.has(b.net)) || (netsB.has(a.net) && netsA.has(b.net))) required = Math.max(required, clearance);
      }
      return required;
    },
    allowStackedVias: options.allowStackedVias ?? true,
    creepageRules,
    diffPairs,
    lengthRules,
    matchGroups,
  };
}

function resolveAdvanced(board: Board, options: RuleOptions) {
  const netIds = new Map(board.nets.map(({ name, id }) => [name, id]));
  const netOf = (name: string, path: string): NetId => {
    const id = netIds.get(name);
    if (id === undefined) throw new RangeError(`${path}: the board has no net "${name}"`);
    return id;
  };
  const padOf = (pin: { readonly ref: string; readonly pin: string } | undefined, net: NetId, path: string): number | null => {
    if (pin === undefined) return null;
    const pad = board.pads.find(({ ref, pin: name }) => ref === pin.ref && name === pin.pin);
    if (pad?.net !== net) throw new RangeError(`${path}: the net has no pin ${pin.ref}-${pin.pin}`);
    return pad.id;
  };

  const creepageRules = (options.creepageRules ?? []).map((rule, index): ResolvedCreepageRule => {
    const path = `creepageRules[${index}]`;
    return {
      netsA: new Set(rule.netsA.map((name) => netOf(name, path))),
      netsB: new Set(rule.netsB.map((name) => netOf(name, path))),
      clearance: lengthOf(rule.clearanceUm, `${path}.clearanceUm`),
      outerLayersOnly: rule.outerLayersOnly ?? true,
    };
  });

  const pairWidths = new Map<NetId, number>();
  const paired = new Set<NetId>();
  const diffPairs = (options.diffPairs ?? []).map((rule, index): ResolvedDiffPair => {
    const path = `diffPairs[${index}]`;
    const legs = [netOf(rule.positive, path), netOf(rule.negative, path)] as const;
    const width = optionalLengthOf(rule.widthUm, `${path}.widthUm`);
    if (width === 0) throw new RangeError(`${path}.widthUm must be a positive length in µm, not ${rule.widthUm}`);
    for (const net of legs) {
      if (paired.has(net)) throw new RangeError(`${path}: net "${board.nets[net]?.name}" is already in a differential pair`);
      paired.add(net);
      if (width !== null) pairWidths.set(net, width);
    }
    return {
      name: rule.name ?? null,
      positive: legs[0],
      negative: legs[1],
      gap: lengthOf(rule.gapUm, `${path}.gapUm`),
      width,
      maxUncoupledLength: optionalLengthOf(rule.maxUncoupledLengthUm, `${path}.maxUncoupledLengthUm`),
      maxSkew: optionalLengthOf(rule.maxSkewUm, `${path}.maxSkewUm`),
    };
  });

  const lengthRules = (options.lengthRules ?? []).map((rule, index): ResolvedLengthRule => {
    const path = `lengthRules[${index}]`;
    const net = netOf(rule.net, path);
    return {
      net,
      min: optionalLengthOf(rule.minUm, `${path}.minUm`),
      max: optionalLengthOf(rule.maxUm, `${path}.maxUm`),
      fromPad: padOf(rule.fromPin, net, `${path}.fromPin`),
      toPad: padOf(rule.toPin, net, `${path}.toPin`),
    };
  });

  const matchGroups = (options.matchGroups ?? []).map((rule, index): ResolvedMatchGroup => {
    const path = `matchGroups[${index}]`;
    return {
      name: rule.name,
      nets: rule.nets.map((name) => netOf(name, path)),
      tolerance: lengthOf(rule.toleranceUm, `${path}.toleranceUm`),
      target: optionalLengthOf(rule.targetUm, `${path}.targetUm`),
    };
  });

  return { creepageRules, diffPairs, lengthRules, matchGroups, pairWidths };
}

/** A length in µm, in units. Throws `RangeError` unless it is finite and not negative. */
function lengthOf(um: number, path: string): number {
  if (!(Number.isFinite(um) && um >= 0)) throw new RangeError(`${path} must be a length in µm that is not negative, not ${um}`);
  return umToUnits(um);
}

const optionalLengthOf = (um: number | undefined, path: string): number | null => (um === undefined ? null : lengthOf(um, path));
