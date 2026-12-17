import type { Board } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import type { Access } from './access.js';
import type { Lattice } from './lattice.js';
import type { Occupancy } from './occupancy.js';
import type { Profiles } from './profiles.js';
import type { StaticMaps } from './static-maps.js';

/** Everything that a search reads. Only `occupancy` changes while a board is routed. */
export interface RouterContext {
  readonly board: Board;
  readonly rules: Rules;
  readonly profiles: Profiles;
  readonly lattice: Lattice;
  readonly maps: StaticMaps;
  readonly access: Access;
  readonly occupancy: Occupancy;
}
