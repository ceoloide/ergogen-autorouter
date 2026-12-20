import { contains, intersects } from '../geom/distance.js';
import type { Point } from '../geom/point.js';
import { type Shape, circle } from '../geom/shapes.js';
import type { Board, LayerId, NetId, Pad } from '../model/board.js';

// A plane is an ideal conductor for its net: what touches its polygon outside the windows is connected to it. It is
// no obstacle to other nets (ARCHITECTURE section 3.4, Copper planes).

/** The shapes of the planes of a net on one layer. They may overlap. */
const planesOn = ({ planes }: Board, net: NetId, layer: LayerId): Shape[] =>
  planes.flatMap((plane) => (plane.net === net && plane.layer === layer ? [plane.shape] : []));

/** Whether p is in a plane of the net on the layer, edges included. */
export function planeContains(board: Board, net: NetId, layer: LayerId, p: Point): boolean {
  return planesOn(board, net, layer).some((plane) => contains(plane, p));
}

/**
 * The layers, routable or not, where a via of this radius at `at` would be connected to a plane of the net. In layer
 * order. A via has copper only on the layers that it spans: by default every layer, as a through via.
 */
export function viaPlaneLayers(board: Board, net: NetId, at: Point, radius: number, span: readonly LayerId[] = board.layers.map(({ id }) => id)): readonly LayerId[] {
  const disc = circle(at, radius);
  return span.filter((layer) => planesOn(board, net, layer).some((plane) => intersects(plane, disc)));
}

/** Whether the pad is connected to a plane of its net, on any layer. */
export function padInPlane(board: Board, { net, copper }: Pad): boolean {
  return net !== null && copper.some(({ layer, shape }) => planesOn(board, net, layer).some((plane) => intersects(plane, shape)));
}
