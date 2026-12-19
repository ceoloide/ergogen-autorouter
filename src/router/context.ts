import type { Board, LayerId } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import type { Access } from './access.js';
import type { Lattice } from './lattice.js';
import type { Occupancy } from './occupancy.js';
import type { Profiles } from './profiles.js';
import type { StaticMaps } from './static-maps.js';

/** The axis along which wires on a layer should preferably run. */
export type Axis = 'horizontal' | 'vertical';

/** Everything that a search reads. Only `occupancy` changes while a board is routed. */
export interface RouterContext {
  readonly board: Board;
  readonly rules: Rules;
  readonly profiles: Profiles;
  readonly lattice: Lattice;
  readonly maps: StaticMaps;
  readonly access: Access;
  readonly occupancy: Occupancy;
  /** The preferred axis of some routable layers. A move across it costs more; a layer without one has none. */
  readonly directions?: ReadonlyMap<LayerId, Axis>;
}
