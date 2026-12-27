import { describe, expect, it } from 'vitest';
import type { Diagnostic } from '../../src/dsn/diagnostics.js';
import type { Board } from '../../src/model/board.js';
import { buildBoard } from '../../src/model/build-board.js';
import { normaliseBoard, withoutAdoption } from '../../src/model/normalise.js';
import { readFixture } from '../helpers/fixtures.js';
import { buildClean, dsn, parse } from './build/dsn.js';

const fixture = (name: string): string => readFixture(`model/normalise/${name}.dsn`);

/** Builds a board that may have warnings. */
function build(text: string): { board: Board; diagnostics: Diagnostic[] } {
  const { board, diagnostics } = buildBoard(parse(text));
  if (board === undefined) throw new Error(JSON.stringify(diagnostics));
  return { board, diagnostics };
}

/** The diagnostics with their messages reduced to the names and numbers in them. */
const summary = (diagnostics: readonly Diagnostic[]): string[] =>
  diagnostics.map(({ severity, code, path, message }) => [severity, code, path, ...(message.match(/"[^"]*"|\b\d+\b/g) ?? [])].join(' '));

const netName = (board: Board, net: number | null): string | undefined => (net === null ? 'none' : board.nets[net]?.name);
const exemptNets = (board: Board) => ({
  holes: board.holes.map(({ exemptNet }) => netName(board, exemptNet)),
  cutouts: board.cutouts.map(({ exemptNet }) => netName(board, exemptNet)),
});

describe('a net-less pad on copper of exactly one net', () => {
  const { board, diagnostics } = build(fixture('netless-pad-adopted'));

  it('joins that net: on a pad, an adopted pad, a wire or a via, or just touching', () => {
    expect(Object.fromEntries(board.pads.map(({ pin, net }) => [pin, netName(board, net)]))).toEqual({
      pad: 'A', onPad: 'A', onAdopted: 'A',
      onWire: 'W', onVia: 'W',
      edge: 'E', touching: 'E',
      // The two in the middle overlap each other, but each meets copper of only one net in the input.
      left: 'L', nextToLeft: 'L', nextToRight: 'R', right: 'R',
    });
  });

  it('is listed by the net, after the pads that the input lists', () => {
    expect(Object.fromEntries(board.nets.map(({ name, pads }) => [name, pads.map((id) => board.pads[id]?.pin)]))).toEqual({
      A: ['pad', 'onPad', 'onAdopted'],
      E: ['edge', 'touching'],
      L: ['left', 'nextToLeft'],
      R: ['right', 'nextToRight'],
      W: ['onWire', 'onVia'],
    });
  });

  it('is without a net again in the board for new copper, which is otherwise the same', () => {
    const { pads, nets, ...rest } = withoutAdoption(board);
    expect(pads.filter(({ net }) => net === null).map(({ pin }) => pin)).toEqual(['onPad', 'onAdopted', 'onWire', 'onVia', 'touching', 'nextToLeft', 'nextToRight']);
    expect(Object.fromEntries(nets.map(({ name, pads: ids }) => [name, ids.map((id) => pads[id]?.pin)]))).toEqual({ A: ['pad'], E: ['edge'], L: ['left'], R: ['right'], W: [] });
    expect(board).toMatchObject(rest);
    const kept = buildClean(fixture('netless-pad-kept'));
    expect(withoutAdoption(kept)).toBe(kept);
  });

  it('is reported, one warning per pad', () => {
    const adopted = (pin: string, net: string): string => `warning netless-pad-adopted pcb/placement/component/place "${pin}" "J1" "${net}"`;
    expect(summary(diagnostics)).toEqual([
      adopted('onPad', 'A'), adopted('onWire', 'W'), adopted('onVia', 'W'), adopted('touching', 'E'),
      adopted('nextToLeft', 'L'), adopted('nextToRight', 'R'), adopted('onAdopted', 'A'),
    ]);
  });

  it('stays net-less on two nets, on another layer, on a plane, on net-less copper, or beside copper', () => {
    const kept = buildClean(fixture('netless-pad-kept'));
    expect(kept.pads.filter(({ net }) => net === null).map(({ pin }) => pin)).toEqual([
      'between', 'behind', 'apart', 'onPlane', 'onNetlessWire', 'onWireOfOtherLayer', 'onNetless', 'onNetlessToo', 'besideVia',
    ]);
    expect(kept.nets.map(({ name, pads }) => [name, pads.length])).toEqual([['L', 1], ['R', 1], ['A', 2], ['P', 0]]);
  });
});

describe('a hole or cutout in pad copper of exactly one net', () => {
  const { board, diagnostics } = build(fixture('opening-exempt'));

  it('does not obstruct that net', () => {
    // Holes centred in one of two pads of a net, at a pad centre, in an adopted pad, and in a pad that a net-less one
    // touches. Cutouts with every corner in a pad.
    expect(exemptNets(board)).toEqual({ holes: ['A', 'B', 'C', 'D'], cutouts: ['E', 'B'] });
  });

  it('is reported, after the adopted pad', () => {
    const hole = (index: number, net: string): string => `warning hole-exempt pcb/library/image/keepout ${index} "${net}"`;
    const cutout = (index: number, net: string): string => `warning cutout-exempt pcb/structure/keepout ${index} "${net}"`;
    expect(diagnostics[0]?.code).toBe('netless-pad-adopted');
    expect(summary(diagnostics.slice(1))).toEqual([hole(0, 'A'), hole(1, 'B'), hole(2, 'C'), hole(3, 'D'), cutout(0, 'E'), cutout(1, 'B')]);
  });

  it('obstructs every net if it meets pads of two nets, only a net-less pad, or none; its window is not part of it', () => {
    const { holes, cutouts } = exemptNets(buildClean(fixture('opening-obstructs')));
    expect({ holes: holes.slice(0, 3), cutouts: cutouts.slice(0, 3) }).toEqual({ holes: ['none', 'none', 'none'], cutouts: ['none', 'none', 'none'] });
  });

  it('obstructs every net if it only meets pads of one net: a hole centred between them, a cutout over the edge of one', () => {
    // As KiCad writes the hole beside the pads of a key switch: wider than the drill by the clearance.
    const { holes, cutouts } = exemptNets(buildClean(fixture('opening-obstructs')));
    expect({ hole: holes[3], cutout: cutouts[3] }).toEqual({ hole: 'none', cutout: 'none' });
  });
});

describe('a rule area over the centre of a connected pad on its layer', () => {
  const { board, diagnostics } = build(fixture('rule-area-released'));

  it('is not enforced if it blocks wires; the same area on the other layer is, and so is one that blocks only vias', () => {
    expect(board.ruleAreas.map(({ layer, blocks, enforced }) => [layer, blocks, enforced])).toEqual([
      [0, 'wires-and-vias', false],
      [1, 'wires-and-vias', true],
      [1, 'wires-and-vias', false],
      // The net of this pad has two pads only because this one has joined it.
      [0, 'wires-and-vias', false],
      [0, 'vias', true],
    ]);
  });

  it('is reported once, however many pads it covers', () => {
    const released = (index: number, pin: string): string => `warning rule-area-not-enforced pcb/structure/keepout ${index} "${pin}" "J1"`;
    expect(diagnostics[0]?.code).toBe('netless-pad-adopted');
    expect(summary(diagnostics.slice(1))).toEqual([released(0, 'a1'), released(2, 'a2'), released(3, 'adopted')]);
  });

  it('is enforced beside the centre, on another layer, over unconnected pads, around a pad in its window, and over no pad', () => {
    expect(buildClean(fixture('rule-area-kept')).ruleAreas.map(({ enforced }) => enforced)).toEqual([true, true, true, true, true]);
  });

  it('is not enforced over the only pad of a net that an input via also needs connected, and is over a pad alone', () => {
    const text = (wiring: string): string =>
      dsn({
        structure: '(keepout "" (polygon F 0  400 400  600 400  600 600  400 600  400 400))',
        placement: '(component I (place A 0 0 front 0))',
        library: '(image I (pin P 1 500 500)) (padstack P (shape (circle F 200)) (attach off))',
        network: '(net N (pins A-1))',
        wiring,
      });
    const withVia = build(text('(via V 2000 2000 (net N))'));
    expect(withVia.board.ruleAreas.map(({ enforced }) => enforced)).toEqual([false]);
    expect(summary(withVia.diagnostics)).toEqual(['warning rule-area-not-enforced pcb/structure/keepout 0 "1" "A"']);
    expect(buildClean(text('')).ruleAreas.map(({ enforced }) => enforced)).toEqual([true]);
  });
});

describe('the outline', () => {
  it('is not enforced if a connected pad lies wholly outside it', () => {
    const { board, diagnostics } = build(fixture('outline-released'));
    expect(board.outline?.enforced).toBe(false);
    expect(summary(diagnostics)).toEqual(['warning outline-not-enforced pcb/structure/boundary "outside" "J1"']);
  });

  it('is enforced if only unconnected pads are outside it', () => {
    expect(buildClean(fixture('outline-kept')).outline?.enforced).toBe(true);
  });

  it.each([
    ['centred on its edge', 1000, true],
    ['centred outside it, with copper inside', 1099, true],
    ['wholly outside it', 1101, false],
  ])('is enforced unless a connected pad lies wholly outside it: a pad %s', (_, x, enforced) => {
    const text = dsn({
      structure: '(boundary (path pcb 0 0 0 1000 0 1000 1000 0 1000))',
      placement: '(component I (place A 0 0 front 0))',
      library: `(image I (pin P 1 500 500) (pin P 2 ${x} 500)) (padstack P (shape (rect F -100 -50 100 50)) (attach off))`,
      network: '(net N (pins A-1 A-2))',
    });
    const { board, diagnostics } = build(text);
    expect(board.outline?.enforced).toBe(enforced);
    expect(summary(diagnostics)).toEqual(enforced ? [] : ['warning outline-not-enforced pcb/structure/boundary "2" "A"']);
  });
});

it.each([
  'netless-pad-adopted', 'netless-pad-kept', 'opening-exempt', 'opening-obstructs',
  'rule-area-released', 'rule-area-kept', 'outline-released', 'outline-kept',
])('a second normalisation changes nothing and reports nothing: %s', (name) => {
  const { board } = build(fixture(name));
  expect(normaliseBoard(board)).toStrictEqual({ board, diagnostics: [] });
});
