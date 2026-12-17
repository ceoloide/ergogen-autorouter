import type { Board, NetId } from '../model/board.js';
import type { ClearanceItem, Rules } from '../model/rules.js';

/** What the wires of a class look like to the router. Classes with the same width and clearance share one. */
export interface WireProfile {
  /** Index into `Profiles.wire`. */
  readonly id: number;
  readonly width: number;
  readonly clearance: number;
}

/** What the vias of a class look like to the router. Classes with the same padstack and clearance share one. */
export interface ViaProfile {
  /** Index into `Profiles.via`. */
  readonly id: number;
  readonly diameter: number;
  readonly clearance: number;
  /** Index into `Board.vias`. */
  readonly via: number;
}

/** The profiles of the active classes: those that have a net with at least two pads. */
export interface Profiles {
  readonly wire: readonly WireProfile[];
  readonly via: readonly ViaProfile[];
  /** The id of the wire profile of the net; -1 for a net with fewer than two pads. */
  wireOf(net: NetId): number;
  /** The id of the via profile of the net; -1 for a net with fewer than two pads. */
  viaOf(net: NetId): number;
  /** The smallest width + clearance of the wire profiles; that of the structure defaults if there is none. */
  readonly finest: number;
}

/** The profiles are in the order of the first net that has them. */
export function buildProfiles(board: Board, rules: Rules): Profiles {
  const wire: WireProfile[] = [];
  const via: ViaProfile[] = [];
  const ids = board.nets.map(({ id: net, classId, pads }) => {
    const padstack = board.classes[classId]?.via;
    if (pads.length < 2 || padstack === undefined) return { wire: -1, via: -1 };
    const own: ClearanceItem = { kind: 'wire', net };
    const clearance = rules.required(own, own);
    const width = rules.wireWidth(net);
    const wireProfile = wire.find((other) => other.width === width && other.clearance === clearance) ?? { id: wire.length, width, clearance };
    wire[wireProfile.id] = wireProfile;
    const viaProfile = via.find((other) => other.via === padstack && other.clearance === clearance) ?? {
      id: via.length,
      diameter: rules.viaDiameter(net),
      clearance,
      via: padstack,
    };
    via[viaProfile.id] = viaProfile;
    return { wire: wireProfile.id, via: viaProfile.id };
  });
  const pitches = wire.map(({ width, clearance }) => width + clearance);
  return {
    wire,
    via,
    wireOf: (net) => ids[net]?.wire ?? -1,
    viaOf: (net) => ids[net]?.via ?? -1,
    finest: pitches.length === 0 ? board.defaults.width + board.defaults.clearance : Math.min(...pitches),
  };
}
