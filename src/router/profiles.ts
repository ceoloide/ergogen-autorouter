import type { Board, LayerId, NetId } from '../model/board.js';
import type { ClearanceItem, Rules } from '../model/rules.js';

/**
 * What the wires of a class look like to the router. Classes with the same width and clearance share one, unless
 * creepage rules tell their nets apart.
 */
export interface WireProfile {
  /** Index into `Profiles.wire`. */
  readonly id: number;
  readonly width: number;
  readonly clearance: number;
  /**
   * Of the probe of a coupled differential pair: the nets of the pair that first uses it, whose clearances it keeps. Its
   * width covers both wires of the pair, and no net has it as `wireOf`.
   */
  readonly legs?: readonly NetId[];
}

/**
 * What a via of a class looks like to the router. Classes with the same padstack and clearance share one, unless
 * creepage rules tell their nets apart.
 */
export interface ViaProfile {
  /** Index into `Profiles.via`. */
  readonly id: number;
  readonly diameter: number;
  readonly clearance: number;
  /** Index into `Board.vias`. */
  readonly via: number;
  /** The layers, routable or not, that the padstack spans: adjacent and ascending. */
  readonly layers: readonly LayerId[];
  /** The first and the last of `layers`. */
  readonly fromLayer: LayerId;
  readonly toLayer: LayerId;
  /**
   * Of the probe of the paired vias of a coupled differential pair: the nets of the pair that first uses it. Its
   * diameter covers both vias of the padstack and the wires that meet them, and no net has it among `viasOf`.
   */
  readonly legs?: readonly NetId[];
}

/**
 * How a differential pair is routed as one: its two wires run side by side, either side of a centre line on the
 * lattice, which the probe of `wire` keeps legal for both. Their centre lines are on lines of the unit grid that are
 * just the width and the gap apart, so that the bends of the wire on the inside are on the unit grid as well.
 */
export interface PairProfile {
  /** Index into `Profiles.pairs`. */
  readonly id: number;
  /** Index into `Rules.diffPairs`. */
  readonly rule: number;
  readonly positive: NetId;
  readonly negative: NetId;
  /** The wider of the wires of the two nets. */
  readonly width: number;
  /** The copper gap between the wires: the gap of the pair, and at least the clearance between the nets. */
  readonly gap: number;
  /**
   * How far the centre line of the wire to the left of the centre line of the pair is from it, and that of the wire to
   * the right, along an axis. Their sum is the mean width and the gap, rounded up.
   */
  readonly axisOffsets: readonly [number, number];
  /**
   * The same at 45°, as multiples of a diagonal step of the unit grid, each √2 long. Their sum is the least whose
   * length is at least the mean width and the gap.
   */
  readonly diagonalOffsets: readonly [number, number];
  /** The largest of the offsets, as a distance. */
  readonly offset: number;
  /** How far a wire may be from the centre line of the pair at a bend of 45°, at most. */
  readonly spread: number;
  /** The coupled probe, as an index into `Profiles.wire`. */
  readonly wire: number;
  /** The probes of the paired vias, as indices into `Profiles.via`: one for each padstack that the classes of both nets have. */
  readonly vias: readonly number[];
  /** How far each via of a pair is from the centre line, for each of `vias`. */
  readonly viaOffsets: readonly number[];
}

/**
 * The profiles of the active classes: those that have an active net. A net is active if it has at least two pads and
 * input vias together, as each of them needs connecting (`needsConnection`).
 */
export interface Profiles {
  readonly wire: readonly WireProfile[];
  readonly via: readonly ViaProfile[];
  /** The id of the wire profile of the net; -1 for a net that is not active. */
  wireOf(net: NetId): number;
  /** The ids of the via profiles of the net, one for each via of its class, in that order; none for a net that is not active. */
  viasOf(net: NetId): readonly number[];
  /** The id of the profile of the primary via of the net, the first of `viasOf`; -1 for a net that is not active. */
  viaOf(net: NetId): number;
  /** The smallest width + clearance of the wire profiles; that of the structure defaults if there is none. */
  readonly finest: number;
  /** One for each differential pair whose nets are both active, in the order of `Rules.diffPairs`. */
  readonly pairs: readonly PairProfile[];
  /** The pair of the net, as an index into `pairs`; -1 if it is in none. */
  pairOf(net: NetId): number;
}

const NONE: readonly number[] = [];

/** The cosine of 22.5°. A wire bends by 45° at most `offset` divided by it from the bend of the centre line. */
const COS_HALF_BEND = Math.sqrt(2 + Math.SQRT2) / 2;

/**
 * The profiles are in the order of the first net that has them, and the via profiles of a net in the order of its class.
 * Nets share a profile only if they are on the same sides of the same creepage rules, because the maps of a profile
 * keep the creepage distances of one of its nets. A net on both sides of a rule keeps the creepage distance from the
 * others on its sides as well, so it shares a profile with none.
 *
 * A net of a differential pair whose gap is larger than the clearance between its nets has profiles of its own, as it
 * keeps that gap from its partner. Each pair has the probes of its coupled wires and vias after all others. Pairs share
 * them if they are alike.
 */
export function buildProfiles(board: Board, rules: Rules): Profiles {
  const wire: WireProfile[] = [];
  const via: ViaProfile[] = [];
  /** The creepage group of each profile, by id: the sides that its nets take in the creepage rules, or its one net. */
  const wireGroups: string[] = [];
  const viaGroups: string[] = [];
  const creepageGroupOf = (net: NetId): string =>
    rules.creepageRules.some(({ netsA, netsB }) => netsA.has(net) && netsB.has(net))
      ? `#${net}`
      : rules.creepageRules.map(({ netsA, netsB }) => `${netsA.has(net) ? 'A' : ''}${netsB.has(net) ? 'B' : ''}`).join(',');
  const wireOfNet = (net: NetId): ClearanceItem => ({ kind: 'wire', net });
  const wider = new Set(
    rules.diffPairs
      .filter(({ positive, negative, gap }) => gap > rules.required(wireOfNet(positive), wireOfNet(negative)))
      .flatMap(({ positive, negative }) => [positive, negative]),
  );
  const groupOf = (net: NetId): string => (wider.has(net) ? `${creepageGroupOf(net)} pair ${net}` : creepageGroupOf(net));
  const inputVias = board.nets.map(() => 0);
  for (const { net } of board.wiring.vias) if (net !== null) inputVias[net] = (inputVias[net] ?? 0) + 1;
  const ids = board.nets.map(({ id: net, classId, pads }) => {
    const padstacks = board.classes[classId]?.vias ?? NONE;
    if (pads.length + (inputVias[net] ?? 0) < 2 || padstacks.length === 0) return { wire: -1, vias: NONE };
    const own: ClearanceItem = { kind: 'wire', net };
    const clearance = rules.required(own, own);
    const width = rules.wireWidth(net);
    const group = groupOf(net);
    const wireProfile =
      wire.find((other) => other.width === width && other.clearance === clearance && wireGroups[other.id] === group) ?? { id: wire.length, width, clearance };
    wire[wireProfile.id] = wireProfile;
    wireGroups[wireProfile.id] = group;
    const vias = padstacks.map((padstack) => {
      const layers = board.vias[padstack]?.layers ?? NONE;
      const viaProfile = via.find((other) => other.via === padstack && other.clearance === clearance && viaGroups[other.id] === group) ?? {
        id: via.length,
        diameter: board.vias[padstack]?.diameter ?? 0,
        clearance,
        via: padstack,
        layers,
        fromLayer: layers[0] ?? 0,
        toLayer: layers.at(-1) ?? 0,
      };
      via[viaProfile.id] = viaProfile;
      viaGroups[viaProfile.id] = group;
      return viaProfile.id;
    });
    return { wire: wireProfile.id, vias };
  });
  const pitches = wire.map(({ width, clearance }) => width + clearance);
  const pairs = pairProfiles(board, rules, wire, via, (net) => ids[net]?.wire ?? -1, creepageGroupOf);
  const pairIds = new Map(pairs.flatMap(({ id, positive, negative }) => [[positive, id], [negative, id]] as const));
  return {
    wire,
    via,
    wireOf: (net) => ids[net]?.wire ?? -1,
    viasOf: (net) => ids[net]?.vias ?? NONE,
    viaOf: (net) => ids[net]?.vias[0] ?? -1,
    finest: pitches.length === 0 ? board.defaults.width + board.defaults.clearance : Math.min(...pitches),
    pairs,
    pairOf: (net) => pairIds.get(net) ?? -1,
  };
}

/**
 * Adds the coupled probes of the pairs to `wire` and `via`, and returns the pairs. A pair is left out unless both of its
 * nets have a wire profile.
 */
function pairProfiles(
  board: Board,
  rules: Rules,
  wire: WireProfile[],
  via: ViaProfile[],
  wireOf: (net: NetId) => number,
  groupOf: (net: NetId) => string,
): PairProfile[] {
  const pairs: PairProfile[] = [];
  const wireGroups = new Map<WireProfile, string>();
  const viaGroups = new Map<ViaProfile, string>();
  rules.diffPairs.forEach(({ positive, negative, gap: pairGap }, rule) => {
    if (wireOf(positive) < 0 || wireOf(negative) < 0) return;
    const legs = [positive, negative] as const;
    const item = (kind: 'wire' | 'via', net: NetId): ClearanceItem => ({ kind, net });
    const width = Math.max(rules.wireWidth(positive), rules.wireWidth(negative));
    const clearance = Math.max(...legs.map((net) => rules.required(item('wire', net), item('wire', net))));
    const gap = Math.max(pairGap, rules.required(item('wire', positive), item('wire', negative)));
    const apart = (rules.wireWidth(positive) + rules.wireWidth(negative)) / 2 + gap;
    const [axis, diagonal] = [Math.ceil(apart), Math.ceil(apart / Math.SQRT2)];
    const axisOffsets = [Math.ceil(axis / 2), axis - Math.ceil(axis / 2)] as const;
    const diagonalOffsets = [Math.ceil(diagonal / 2), diagonal - Math.ceil(diagonal / 2)] as const;
    const offset = Math.max(axisOffsets[0], diagonalOffsets[0] * Math.SQRT2);
    const spread = Math.ceil(offset / COS_HALF_BEND) + 1;
    const group = legs.map(groupOf).join('|');
    const wireWidth = 2 * spread + width;
    const shared = wire.find((other) => other.legs !== undefined && other.width === wireWidth && other.clearance === clearance && wireGroups.get(other) === group);
    const wireProfile = shared ?? { id: wire.length, width: wireWidth, clearance, legs };
    wire[wireProfile.id] = wireProfile;
    wireGroups.set(wireProfile, group);
    const theirs = new Set(board.classes[board.nets[negative]?.classId ?? -1]?.vias ?? NONE);
    const padstacks = (board.classes[board.nets[positive]?.classId ?? -1]?.vias ?? NONE).filter((padstack) => theirs.has(padstack));
    const viaOffsets = padstacks.map((padstack) => {
      const diameter = board.vias[padstack]?.diameter ?? 0;
      return Math.max(Math.ceil(offset), Math.ceil((diameter + rules.required(item('via', positive), item('via', negative))) / 2) + 1);
    });
    const vias = padstacks.map((padstack, index) => {
      const layers = board.vias[padstack]?.layers ?? NONE;
      const reach = (viaOffsets[index] ?? 0) + Math.ceil(Math.max(board.vias[padstack]?.diameter ?? 0, width) / 2) + 1;
      const found = via.find((other) => other.legs !== undefined && other.via === padstack && other.diameter === 2 * reach && other.clearance === clearance && viaGroups.get(other) === group);
      const viaProfile = found ?? { id: via.length, diameter: 2 * reach, clearance, via: padstack, layers, fromLayer: layers[0] ?? 0, toLayer: layers.at(-1) ?? 0, legs };
      via[viaProfile.id] = viaProfile;
      viaGroups.set(viaProfile, group);
      return viaProfile.id;
    });
    pairs.push({ id: pairs.length, rule, positive, negative, width, gap, axisOffsets, diagonalOffsets, offset, spread, wire: wireProfile.id, vias, viaOffsets });
  });
  return pairs;
}
