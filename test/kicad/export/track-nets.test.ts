import { describe, expect, it } from 'vitest';
import type { Board } from '../../../src/model/board.js';
import { exported, footprint, kicadBoard } from './helpers.js';

// Two pads 10 mm apart on F.Cu: "1" on net A at (10, 10) and "2" on net B at (20, 10), and one on B.Cu on net A at (10, 20).
const PADS = footprint(
  'U1',
  '0 0',
  '(pad "1" smd rect (at 10 10) (size 1 1) (layers "F.Cu") (net "A")) ' +
    '(pad "2" smd rect (at 20 10) (size 1 1) (layers "F.Cu") (net "B")) ' +
    '(pad "3" smd rect (at 10 20) (size 1 1) (layers "B.Cu") (net "A"))',
);

const OUTLINE = '(gr_rect (start 0 0) (end 40 40) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))';

const segment = (x0: number, y0: number, x1: number, y1: number, layer: string, net?: string): string =>
  `(segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width 0.25) (layer "${layer}")${net === undefined ? '' : ` (net "${net}")`})`;
const via = (x: number, y: number, net?: string): string => `(via (at ${x} ${y}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")${net === undefined ? '' : ` (net "${net}")`})`;

const nameOf = (board: Board, net: number | null): string | null => (net === null ? null : (board.nets[net]?.name ?? '?'));

function nets(body: string): { wires: (string | null)[]; vias: (string | null)[]; warnings: string[] } {
  const { board, diagnostics } = exported(kicadBoard(`${PADS} ${OUTLINE} ${body}`));
  return {
    wires: board.wiring.wires.map(({ net }) => nameOf(board, net)),
    vias: board.wiring.vias.map(({ net }) => nameOf(board, net)),
    warnings: diagnostics.map(({ code, message }) => `${code}: ${message}`),
  };
}

const warning = (count: number): string =>
  `kicad-track-net-from-pad: ${count} tracks and vias take the net of the pads they touch, as KiCad gives it on load`;

describe('exportKicadPcb: the nets of tracks (B19)', () => {
  it('keeps the tags of tracks that agree with the pads they touch, without a warning', () => {
    expect(nets(`${segment(10, 10, 15, 10, 'F.Cu', 'A')} ${segment(15, 10, 15, 5, 'F.Cu', 'A')}`)).toEqual({ wires: ['A', 'A'], vias: [], warnings: [] });
  });

  it('gives an untagged track the net of the pad it touches', () => {
    expect(nets(segment(10, 10, 15, 10, 'F.Cu'))).toEqual({ wires: ['A'], vias: [], warnings: [warning(1)] });
  });

  it('gives a track tagged with another net the net of the pads its group touches', () => {
    expect(nets(`${segment(10, 10, 15, 10, 'F.Cu', 'B')} ${segment(15, 10, 15, 5, 'F.Cu')}`)).toEqual({ wires: ['A', 'A'], vias: [], warnings: [warning(2)] });
  });

  it('keeps the tags of a group that touches pads of two nets', () => {
    expect(nets(`${segment(10, 10, 15, 10, 'F.Cu', 'B')} ${segment(15, 10, 20, 10, 'F.Cu')}`)).toEqual({ wires: ['B', null], vias: [], warnings: [] });
  });

  it('keeps the tags of a group that touches no pad', () => {
    expect(nets(`${segment(30, 30, 35, 30, 'F.Cu', 'B')} ${segment(35, 30, 35, 35, 'F.Cu')}`)).toEqual({ wires: ['B', null], vias: [], warnings: [] });
  });

  it('joins tracks on both layers through a via, and not tracks on different layers that only cross', () => {
    // F.Cu from pad 1 to a via at (5, 15), B.Cu from the via to pad 3; a B.Cu track under pad 1 stays apart.
    const body = `${segment(10, 10, 5, 15, 'F.Cu')} ${via(5, 15)} ${segment(5, 15, 10, 20, 'B.Cu', 'B')} ${segment(8, 10, 12, 10, 'B.Cu', 'B')}`;
    expect(nets(body)).toEqual({ wires: ['A', 'A', 'B'], vias: ['A'], warnings: [warning(3)] });
  });
});
