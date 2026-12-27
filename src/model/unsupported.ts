import type { Diagnostic } from '../dsn/diagnostics.js';
import type { Dec, DsnDocument, DsnShape, DsnXY } from '../dsn/document.js';
import { decimalToUnits } from '../geom/units.js';
import type { Layer, LayerId } from './board.js';

/** Every supported DSN has lengths in µm with a resolution of 0.1 µm, which is one unit. */
export const UNITS_PER_UM = 10;

type Padstack = DsnDocument['library']['padstacks'][number];
type Finding = Omit<Diagnostic, 'severity' | 'code'>;

export interface UnsupportedConstruct {
  readonly code: string;
  readonly severity: Diagnostic['severity'];
  /** One finding per occurrence. */
  readonly find: (document: DsnDocument) => readonly Finding[];
}

/** NaN, which equals nothing, if the value is out of range. */
function unitsOrNaN(text: Dec): number {
  try {
    return decimalToUnits(text, UNITS_PER_UM);
  } catch {
    return NaN;
  }
}

// The readers below return null for what the board cannot hold. The table reports exactly those cases, and
// `buildBoard` reads the rest through the same functions.

export function layerType(text: string): Layer['type'] | null {
  return text === 'signal' || text === 'power' || text === 'jumper' ? text : null;
}

/** The corners of the region that a shape outlines, without the repeated closing point. */
export function regionCorners(shape: DsnShape): readonly DsnXY[] | null {
  if (shape.kind === 'rect') {
    const { a, b } = shape;
    return [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
  }
  if (shape.kind === 'circle' || unitsOrNaN(shape.width) !== 0) return null;
  const { points } = shape;
  const first = points[0];
  const last = points.at(-1);
  const corners = first?.x === last?.x && first?.y === last?.y ? points.slice(0, -1) : points;
  return corners.length >= 3 ? corners : null;
}

/** Whether a shape of a plane, keepout or window outlines an area. A boundary may also be a closed path. */
const isArea = (shape: DsnShape): boolean => shape.kind !== 'path' && regionCorners(shape) !== null;

/**
 * The diameter in units and the layers of a padstack that is the same centred circle on each of two or more adjacent
 * layers, or on the one layer of a board that has one: a through, blind or buried via. Layers are indices into
 * `layers`, in ascending order.
 */
export function viaSpan({ shapes }: Padstack, layers: readonly { readonly name: string }[]): { diameter: number; layers: LayerId[] } | null {
  const first = shapes[0];
  if (first?.kind !== 'circle') return null;
  const diameter = unitsOrNaN(first.diameter);
  // -1, which sorts first, for a shape that does not match the first.
  const ids = shapes
    .map((shape) =>
      shape.kind === 'circle' &&
      unitsOrNaN(shape.diameter) === diameter &&
      (shape.center === undefined || (unitsOrNaN(shape.center.x) === 0 && unitsOrNaN(shape.center.y) === 0))
        ? layers.findIndex(({ name }) => name === shape.layer)
        : -1,
    )
    .sort((a, b) => a - b);
  const from = ids[0] ?? -1;
  const isSpan = diameter > 0 && ids.length >= Math.min(2, layers.length) && from >= 0 && ids.every((id, index) => id === from + index);
  return isSpan ? { diameter, layers: ids } : null;
}

/** The names of all padstacks used as a via, each once: those of the structure first. */
export function viaPadstackNames({ structure, network, wiring }: DsnDocument): readonly string[] {
  return [
    ...new Set([
      ...structure.vias,
      ...network.classes.flatMap(({ useVia }) => useVia),
      ...wiring.vias.map(({ padstack }) => padstack),
    ]),
  ];
}

/** A keyword that the DSN parser does not model, wherever it occurs. */
function keyword(name: string, severity: Diagnostic['severity'], effect: string): UnsupportedConstruct {
  return {
    code: `unsupported-${name.replaceAll('_', '-')}`,
    severity,
    find: ({ unknownKeywords }) =>
      unknownKeywords
        .filter(({ path }) => path.slice(path.lastIndexOf('/') + 1) === name)
        .map(({ path, pos }) => ({ message: `"(${name}" is not supported: ${effect}`, path, pos })),
  };
}

function findAreaShapes({ structure }: DsnDocument): Finding[] {
  const areas = [
    ...structure.planes.map((area) => ({ area, head: 'plane' })),
    ...structure.keepouts.map((area) => ({ area, head: 'keepout' })),
    ...structure.viaKeepouts.map((area) => ({ area, head: 'via_keepout' })),
    ...(structure.wireKeepouts ?? []).map((area) => ({ area, head: 'wire_keepout' })),
  ].flatMap(({ area, head }) =>
    [area.shape, ...area.windows].map((shape) => ({ shape, head, isArea: isArea(shape) })),
  );
  const boundary = structure.boundary.map((shape) => ({ shape, head: 'boundary', isArea: regionCorners(shape) !== null }));
  return [...boundary, ...areas]
    .filter(({ isArea }) => !isArea)
    .map(({ shape, head }) => ({ message: `this ${shape.kind} does not outline an area`, path: `pcb/structure/${head}/${shape.kind}` }));
}

/**
 * Every construct that changes what routing the board means and that `Board` does not model. One that would
 * add or remove copper, an obstacle or a required connection is an error; a directive that the router may
 * ignore is a warning. References to things that do not exist are not here: `buildBoard` reports those.
 */
export const UNSUPPORTED: readonly UnsupportedConstruct[] = [
  keyword('control', 'warning', 'its routing directives are ignored'),
  keyword('grid', 'warning', 'routing is not restricted to it'),
  keyword('via_rule', 'warning', 'the via of the net class is used'),
  keyword('fromto', 'error', 'it defines required connections'),
  keyword('order', 'error', 'it defines required connections'),
  keyword('qarc', 'error', 'the shape would be missing'),
  keyword('polyline_path', 'error', 'the shape would be missing'),
  keyword('bend_keepout', 'error', 'the obstacle would be missing'),
  keyword('conductor', 'error', 'the copper would be missing'),
  // The parser models these three in the structure, and the two keepouts in an image too, but nowhere else.
  keyword('via_keepout', 'error', 'the obstacle would be missing'),
  keyword('wire_keepout', 'error', 'the obstacle would be missing'),
  keyword('via', 'error', 'the copper would be missing'),
  {
    code: 'unsupported-unit',
    severity: 'error',
    find: ({ unit, resolution }) => [
      ...(resolution.unit === 'um' && Number(resolution.value) === UNITS_PER_UM
        ? []
        : [{ message: `the resolution must be "um 10", not "${resolution.unit} ${resolution.value}"`, path: 'pcb/resolution' }]),
      ...(unit === 'um' ? [] : [{ message: `the unit must be "um", not "${unit}"`, path: 'pcb/unit' }]),
    ],
  },
  {
    code: 'unsupported-layer-type',
    severity: 'error',
    find: ({ structure }) =>
      structure.layers
        .filter(({ type }) => layerType(type) === null)
        .map(({ name, type }) => ({ message: `layer "${name}" has the unknown type "${type}"`, path: 'pcb/structure/layer/type' })),
  },
  { code: 'unsupported-area-shape', severity: 'error', find: findAreaShapes },
  {
    code: 'unsupported-pad-shape',
    severity: 'error',
    find: ({ library }) =>
      library.padstacks.flatMap(({ id, shapes }) =>
        shapes
          .filter((shape) => (shape.kind === 'path' ? shape.points.length !== 2 : shape.kind !== 'circle' && regionCorners(shape) === null))
          .map(({ kind }) => ({
            message: `padstack "${id}" has a ${kind} that is neither an oval nor an area`,
            path: `pcb/library/padstack/shape/${kind}`,
          })),
      ),
  },
  {
    code: 'unsupported-image-keepout',
    severity: 'error',
    find: ({ library }) =>
      library.images.flatMap(({ id, keepouts, viaKeepouts = [], wireKeepouts = [] }) =>
        [
          ...keepouts.map((area) => ({ area, head: 'keepout' })),
          ...viaKeepouts.map((area) => ({ area, head: 'via_keepout' })),
          ...wireKeepouts.map((area) => ({ area, head: 'wire_keepout' })),
        ]
          .filter(({ area: { shape, windows } }) => !(shape.kind === 'circle' ? windows.length === 0 : isArea(shape) && windows.every(isArea)))
          .map(({ head }) => ({ message: `image "${id}" has a ${head} that is neither a plain circle nor an area`, path: `pcb/library/image/${head}` })),
      ),
  },
  {
    code: 'unsupported-wire-shape',
    severity: 'error',
    find: ({ wiring }) =>
      wiring.wires
        .filter(({ shape }) => shape.kind !== 'path' || shape.points.length < 2)
        .map(({ shape }) => ({ message: 'a wire must be a path of at least two points', path: `pcb/wiring/wire/${shape.kind}` })),
  },
  {
    code: 'unsupported-via-padstack',
    severity: 'error',
    find: (document) => {
      const viaNames = viaPadstackNames(document);
      return document.library.padstacks
        .filter((padstack) => viaNames.includes(padstack.id) && viaSpan(padstack, document.structure.layers) === null)
        .map(({ id }) => ({
          message: `via padstack "${id}" is not one centred circle of one diameter on each of two or more adjacent layers`,
          path: 'pcb/library/padstack',
        }));
    },
  },
  {
    code: 'unsupported-attach',
    severity: 'warning',
    find: ({ library }) =>
      library.padstacks
        .filter(({ attach }) => attach !== undefined && attach !== 'off')
        .map(({ id }) => ({ message: `padstack "${id}" allows vias in pads, but none will be placed there`, path: 'pcb/library/padstack/attach' })),
  },
  {
    code: 'unsupported-use-via',
    severity: 'warning',
    find: ({ network }) =>
      network.classes
        .filter(({ useVia }) => useVia.length === 0)
        .map(({ name }) => ({ message: `class "${name}" names no via: the first via of the structure is used`, path: 'pcb/network/class' })),
  },
  {
    code: 'unsupported-clearance-type',
    severity: 'warning',
    find: ({ structure, network }) =>
      [
        ...structure.rule.clearances.filter(({ type }) => type !== 'smd_smd').map(({ type }) => ({ type, path: 'pcb/structure/rule/clearance' })),
        ...network.classes.flatMap(({ rule }) => rule.clearances.map(({ type }) => ({ type, path: 'pcb/network/class/rule/clearance' }))),
      ]
        .filter(({ type }) => type !== undefined)
        .map(({ type, path }) => ({ message: `the clearance of type "${type}" is ignored`, path })),
  },
];

export function findUnsupported(document: DsnDocument): Diagnostic[] {
  return UNSUPPORTED.flatMap(({ code, severity, find }) => find(document).map((finding) => ({ severity, code, ...finding })));
}
