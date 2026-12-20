import type { Board, LayerId } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import type { Access } from './access.js';
import type { Lattice } from './lattice.js';
import type { Occupancy } from './occupancy.js';
import type { Profiles } from './profiles.js';
import type { StaticMaps } from './static-maps.js';

/** The axis along which wires on a layer should preferably run. */
export type Axis = 'horizontal' | 'vertical';

/**
 * The memory of a search, 5 bytes per node of the lattice, which every search on it reuses instead of allocating its
 * own. A search numbers the nodes of its window from 0 and only uses as many as the window has.
 */
export interface SearchScratch {
  /** The cheapest known cost of each node. A search resets those of its window before it starts. */
  readonly costs: Uint32Array;
  /** How each node was reached. Only read for a node that the search reached, so it is never reset. */
  readonly cameFrom: Uint8Array;
  /**
   * Which via of its class a node was reached by, if it was by a via, as an index into `Profiles.viasOf`. The first
   * search of a net whose class has more than one via allocates it, so most boards never need this sixth byte per node.
   */
  cameVia?: Uint8Array;
  /** Whether a search holds it. Searches on one context must not interleave. */
  inUse: boolean;
}

/** Allocates the search memory for every node of the lattice. */
export function createSearchScratch({ nx, ny, layers }: Lattice): SearchScratch {
  const nodes = nx * ny * layers.length;
  return { costs: new Uint32Array(nodes), cameFrom: new Uint8Array(nodes), inUse: false };
}

/**
 * Everything that a search reads. While a board is routed, `occupancy` changes, and each search writes to `scratch`,
 * which only one search at a time may hold.
 */
export interface RouterContext {
  readonly board: Board;
  readonly rules: Rules;
  readonly profiles: Profiles;
  readonly lattice: Lattice;
  readonly maps: StaticMaps;
  readonly access: Access;
  readonly occupancy: Occupancy;
  readonly scratch: SearchScratch;
  /** The preferred axis of some routable layers. A move across it costs more; a layer without one has none. */
  readonly directions?: ReadonlyMap<LayerId, Axis>;
}
