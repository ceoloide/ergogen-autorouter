import { describe, expect, it } from 'vitest';
import type { Board } from '../../src/model/board.js';
import { buildBoard } from '../../src/model/build-board.js';
import { applyRuleOverrides } from '../../src/model/overrides.js';
import { readFixture } from '../helpers/fixtures.js';
import { buildClean, dsn, outcome, parse } from './build/dsn.js';

const FOUR_LAYERS = '(layer F (type signal)) (layer In1 (type signal)) (layer In2 (type signal)) (layer B (type signal))';

/** A four-layer board whose only via is the padstack T with circles of 600 µm on the given layers. */
const fourLayers = (layers: readonly string[], sections: { network?: string; wiring?: string; placement?: string; library?: string } = {}): string =>
  dsn({
    layers: FOUR_LAYERS,
    vias: '(via T)',
    ...sections,
    library: `(padstack T ${layers.map((layer) => `(shape (circle ${layer} 600))`).join(' ')}) ${sections.library ?? ''}`,
  });

function fixtureBoard(): Board {
  const { board, diagnostics } = buildBoard(parse(readFixture('blind-buried/board.dsn')));
  if (board === undefined) throw new Error(JSON.stringify(diagnostics));
  expect(diagnostics).toEqual([]);
  return board;
}

describe('blind and buried via padstacks', () => {
  it('are read with the layers that they span, in ascending order, without a diagnostic', () => {
    expect(fixtureBoard().vias).toEqual([
      { name: 'Through', diameter: 6000, layers: [0, 1, 2, 3] },
      { name: 'BlindTop', diameter: 5000, layers: [0, 1] },
      { name: 'BlindBottom', diameter: 5000, layers: [2, 3] },
      { name: 'Buried', diameter: 4000, layers: [1, 2] },
    ]);
  });

  it('give a class every via that it names, each once and the first as its primary via', () => {
    expect(fixtureBoard().classes).toEqual([
      { name: 'Stacked', width: 2000, clearance: 2000, via: 0, vias: [0, 1, 2, 3] },
      { name: 'Plain', width: 2000, clearance: 2000, via: 0, vias: [0] },
    ]);
  });

  it('may make a partial via the primary via of a class', () => {
    const { classes, vias } = buildClean(fourLayers(['In1', 'In2'], { network: '(class C (circuit (use_via T)))' }));
    expect(vias).toEqual([{ name: 'T', diameter: 6000, layers: [1, 2] }]);
    expect(classes).toEqual([{ name: 'C', width: 2000, clearance: 2000, via: 0, vias: [0] }]);
  });

  it.each([
    ['a span with a gap', ['F', 'In2']],
    ['a span with a gap in its middle', ['F', 'In1', 'B']],
    ['one layer of four', ['In1']],
    ['a layer twice', ['In1', 'In1']],
    ['a layer that the board does not have', ['In1', 'In3']],
  ])('are not supported for %s', (_, layers) => {
    expect(outcome(fourLayers(layers))).toEqual(['error unsupported-via-padstack']);
  });

  it('may be the one layer of a one-layer board', () => {
    const text = '(pcb one (resolution um 10) (unit um) (structure (layer F (type signal)) (via T) (rule (width 200) (clearance 200))) (library (padstack T (shape (circle F 600)))))';
    expect(buildClean(text).vias).toEqual([{ name: 'T', diameter: 6000, layers: [0] }]);
  });
});

describe('the input copper of a via, which normalisation reads', () => {
  // A net-less pad on B, under an input via of net A.
  const placed = (via: readonly string[]): Board => {
    const { board, diagnostics } = buildBoard(
      parse(
        fourLayers(via, {
          placement: '(component Back (place P 1000 -1000 front 0))',
          library: '(image Back (pin BackPad 1 0 0)) (padstack BackPad (shape (circle B 800)))',
          network: '(net A)',
          wiring: '(via T 1000 -1000 (net A))',
        }),
      ),
    );
    if (board === undefined) throw new Error(JSON.stringify(diagnostics));
    return board;
  };

  it('is only on the layers of its padstack', () => {
    expect(placed(['F', 'In1']).pads[0]?.net).toBeNull();
    expect(placed(['In2', 'B']).pads[0]?.net).toBe(0);
    expect(placed(['F', 'In1', 'In2', 'B']).pads[0]?.net).toBe(0);
  });
});

describe('a rule override of the via of a class', () => {
  it('replaces every via of the class with one through via', () => {
    const { board } = applyRuleOverrides(fixtureBoard(), { netClasses: { Stacked: { via: { diameter: 700, drill: 350 } } } });
    expect(board.vias.at(-1)).toEqual({ name: 'Via[0-3]_700:350_um', diameter: 7000, layers: [0, 1, 2, 3] });
    expect(board.classes.map(({ name, via, vias }) => [name, via, vias])).toEqual([['Stacked', 4, [4]], ['Plain', 0, [0]]]);
  });

  it('replaces every via of the class even when the through via that it names is already the primary via', () => {
    const fixture = fixtureBoard();
    const named: Board = { ...fixture, vias: fixture.vias.map((via, id) => (id === 0 ? { ...via, name: 'Via[0-3]_600:300_um' } : via)) };
    const { board } = applyRuleOverrides(named, { netClasses: { Stacked: { via: { diameter: 600, drill: 300 } } } });
    expect(board.vias).toEqual(named.vias);
    expect(board.classes.map(({ name, via, vias }) => [name, via, vias])).toEqual([['Stacked', 0, [0]], ['Plain', 0, [0]]]);
  });

  it('does not reuse a via of the board whose name says through but whose padstack is not', () => {
    const board = buildClean(fourLayers(['F', 'In1'], { network: '(class C (circuit (use_via T)))' }));
    const named: Board = { ...board, vias: [...board.vias, { name: 'Via[0-3]_700:350_um', diameter: 7000, layers: [0, 1] }] };
    expect(() => applyRuleOverrides(named, { allNetClasses: { via: { diameter: 700, drill: 350 } } })).toThrow(RangeError);
  });
});
