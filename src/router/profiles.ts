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
}

/** The profiles of the active classes: those that have a net with at least two pads. */
export interface Profiles {
  readonly wire: readonly WireProfile[];
  readonly via: readonly ViaProfile[];
  /** The id of the wire profile of the net; -1 for a net with fewer than two pads. */
  wireOf(net: NetId): number;
  /** The ids of the via profiles of the net, one for each via of its class, in that order; none for a net with fewer than two pads. */
  viasOf(net: NetId): readonly number[];
  /** The id of the profile of the primary via of the net, the first of `viasOf`; -1 for a net with fewer than two pads. */
  viaOf(net: NetId): number;
  /** The smallest width + clearance of the wire profiles; that of the structure defaults if there is none. */
  readonly finest: number;
}

const NONE: readonly number[] = [];

/**
 * The profiles are in the order of the first net that has them, and the via profiles of a net in the order of its class.
 * Nets share a profile only if they are on the same sides of the same creepage rules, because the maps of a profile
 * keep the creepage distances of one of its nets. A net on both sides of a rule keeps the creepage distance from the
 * others on its sides as well, so it shares a profile with none.
 */
export function buildProfiles(board: Board, rules: Rules): Profiles {
  const wire: WireProfile[] = [];
  const via: ViaProfile[] = [];
  /** The creepage group of each profile, by id: the sides that its nets take in the creepage rules, or its one net. */
  const wireGroups: string[] = [];
  const viaGroups: string[] = [];
  const groupOf = (net: NetId): string =>
    rules.creepageRules.some(({ netsA, netsB }) => netsA.has(net) && netsB.has(net))
      ? `#${net}`
      : rules.creepageRules.map(({ netsA, netsB }) => `${netsA.has(net) ? 'A' : ''}${netsB.has(net) ? 'B' : ''}`).join(',');
  const ids = board.nets.map(({ id: net, classId, pads }) => {
    const padstacks = board.classes[classId]?.vias ?? NONE;
    if (pads.length < 2 || padstacks.length === 0) return { wire: -1, vias: NONE };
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
  return {
    wire,
    via,
    wireOf: (net) => ids[net]?.wire ?? -1,
    viasOf: (net) => ids[net]?.vias ?? NONE,
    viaOf: (net) => ids[net]?.vias[0] ?? -1,
    finest: pitches.length === 0 ? board.defaults.width + board.defaults.clearance : Math.min(...pitches),
  };
}
