import type { DsnDocument } from '../../../src/dsn/document.js';
import { parseDsn } from '../../../src/dsn/parse.js';
import type { Board } from '../../../src/model/board.js';
import { buildBoard } from '../../../src/model/build-board.js';

export interface Sections {
  /** Everything between the id and the structure, which is `um` with a resolution of `um 10` by default. */
  units?: string;
  layers?: string;
  structure?: string;
  /** The `(via …)` of the structure. */
  vias?: string;
  rule?: string;
  placement?: string;
  library?: string;
  network?: string;
  wiring?: string;
}

/** A board with the layers F and B, a via padstack V, and the given content added or replaced. */
export function dsn(sections: Sections = {}): string {
  const {
    units = '(resolution um 10) (unit um)',
    layers = '(layer F (type signal)) (layer B (type signal))',
    structure = '',
    vias = '(via V)',
    rule = '(rule (width 200) (clearance 200))',
    placement = '',
    library = '',
    network = '',
    wiring = '',
  } = sections;
  return `(pcb test ${units}
(structure ${layers} ${structure} ${vias} ${rule})
(placement ${placement})
(library ${library}
(padstack V (shape (circle F 600)) (shape (circle B 600)) (attach off)))
(network ${network})
(wiring ${wiring}))`;
}

export function parse(text: string): DsnDocument {
  const { document, diagnostics } = parseDsn(text);
  if (document === undefined) throw new Error(JSON.stringify(diagnostics));
  return document;
}

/** Builds a board that must have no diagnostics. */
export function buildClean(text: string): Board {
  const { board, diagnostics } = buildBoard(parse(text));
  if (board === undefined || diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));
  return board;
}

/** The severities and codes that `buildBoard` reports. Checks that the board is absent iff there is an error. */
export function outcome(text: string): string[] {
  const { board, diagnostics } = buildBoard(parse(text));
  if ((board === undefined) !== diagnostics.some(({ severity }) => severity === 'error')) throw new Error('the board must be absent iff there is an error');
  return diagnostics.map(({ severity, code }) => `${severity} ${code}`);
}
