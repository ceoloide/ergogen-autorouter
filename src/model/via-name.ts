import { decimalToUnits } from '../geom/units.js';
import type { ViaPadstack } from './board.js';
import { UNITS_PER_UM } from './unsupported.js';

/** A length in units as µm, in the shortest decimal that reads back as the same number. */
const umText = (units: number): string => String(units / UNITS_PER_UM);

/** The name of a through via over `layerCount` layers, such as `Via[0-1]_600:300_um`. Lengths are in units. */
export function viaPadstackName(layerCount: number, diameter: number, drill: number): string {
  return `Via[0-${layerCount - 1}]_${umText(diameter)}:${umText(drill)}_um`;
}

// Six integer digits keep a length in µm within the bounds of `decimalToUnits`.
const SIZES = /_(\d{1,6}(?:\.\d{1,6})?):(\d{1,6}(?:\.\d{1,6})?)_um$/;

/** The drill of a via in units, which only its name can carry: null unless it ends `_<d>:<k>_um` and `d` is its diameter. */
export function viaDrill(via: Pick<ViaPadstack, 'name' | 'diameter'>): number | null {
  const match = SIZES.exec(via.name);
  if (match === null) return null;
  const [, diameter = '', drill = ''] = match;
  return decimalToUnits(diameter, UNITS_PER_UM) === via.diameter ? decimalToUnits(drill, UNITS_PER_UM) : null;
}
