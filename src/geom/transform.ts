import type { Point } from './point.js';
import type { Rotation } from './trig.js';
import { roundHalfEven } from './units.js';

export type Side = 'front' | 'back';

/** A point in units that is not snapped yet, so its coordinates may be fractional. */
export interface FinePoint {
  readonly x: number;
  readonly y: number;
}

export interface Placement {
  readonly at: FinePoint;
  readonly rotation: Rotation;
  readonly side: Side;
}

function rotateThenMove(point: FinePoint, { cos, sin }: Rotation, by: FinePoint): FinePoint {
  return {
    x: by.x + (cos * point.x - sin * point.y),
    y: by.y + (sin * point.x + cos * point.y),
  };
}

/**
 * Maps a padstack shape point to the board: `at + R(rotation) · M(pinAt + R(pinRotation) · shapePoint)`.
 * On the back, M mirrors the whole image-space point, (x, y) to (-x, y). Only the result is snapped.
 */
export function placeImagePoint(
  shapePoint: FinePoint,
  pinRotation: Rotation,
  pinAt: FinePoint,
  placement: Placement,
): Point {
  const image = rotateThenMove(shapePoint, pinRotation, pinAt);
  const mirrored = placement.side === 'back' ? { x: -image.x, y: image.y } : image;
  const world = rotateThenMove(mirrored, placement.rotation, placement.at);
  return { x: roundHalfEven(world.x), y: roundHalfEven(world.y) };
}

/** The board layer of an image layer: a back placement reverses the layer order. */
export function mirrorLayerIndex(layerIndex: number, layerCount: number, side: Side): number {
  return side === 'back' ? layerCount - 1 - layerIndex : layerIndex;
}
