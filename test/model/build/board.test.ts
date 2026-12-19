import { describe, expect, it } from 'vitest';
import { contains } from '../../../src/geom/distance.js';
import type { Point } from '../../../src/geom/point.js';
import { type Shape, capsule, circle } from '../../../src/geom/shapes.js';
import { EMPTY_WIRING } from '../../../src/model/board.js';
import { buildBoard } from '../../../src/model/build-board.js';
import { readFixture } from '../../helpers/fixtures.js';
import { buildClean, dsn, outcome, parse } from './dsn.js';

/** Whether the shape covers each of the points, which are given in µm. */
const covers = (shape: Shape | undefined, ...points: readonly (readonly [number, number])[]): boolean[] =>
  points.map(([x, y]) => shape !== undefined && contains(shape, { x: x * 10, y: y * 10 }));

describe('nets and classes', () => {
  const { board, diagnostics } = buildBoard(parse(readFixture('model/build/nets.dsn')));
  if (board === undefined) throw new Error('no board');
  const net = (name: string) => board.nets.find((candidate) => candidate.name === name);
  const pin = (id: number): string => `${board.pads[id]?.ref} ${board.pads[id]?.pin}`;

  it('merges a net that is declared twice, with a warning', () => {
    expect(diagnostics).toMatchObject([{ severity: 'warning', code: 'duplicate-net-merged', path: 'pcb/network/net' }]);
    expect(net('GND')?.pads.map(pin)).toEqual(['R1 1', 'Gnd-Via_84 1', 'U7 1']);
  });

  it('numbers the declared nets in file order, then those that only a plane names', () => {
    expect(board.nets.map(({ id, name }) => [id, name])).toEqual([[0, 'GND'], [1, 'SIG'], [2, 'LOOSE'], [3, 'Pour']]);
    expect(net('Pour')?.pads).toEqual([]);
  });

  it('gives each pad the net that lists it', () => {
    expect(net('SIG')?.pads.map(pin)).toEqual(['R1 1@1', 'U7 T_-']);
    for (const { id, pads } of board.nets) for (const pad of pads) expect(board.pads[pad]?.net).toBe(id);
    expect(board.pads.filter((pad) => pad.net === null).map(({ id }) => pin(id))).toEqual(['R1 T_-', 'Gnd-Via_84 1@1', 'Gnd-Via_84 T_-']);
  });

  it('reads the classes, with a zero clearance and a 6 µm width', () => {
    expect(board.vias).toEqual([{ name: 'Small', diameter: 6000, layers: [0, 1] }, { name: 'Large', diameter: 8000, layers: [0, 1] }]);
    expect(board.classes.slice(0, 2)).toEqual([
      { name: 'Default', width: 2500, clearance: 2001, via: 0, vias: [0] },
      { name: 'Power', width: 60, clearance: 0, via: 1, vias: [1] },
    ]);
    expect(board.defaults).toEqual({ width: 2000, clearance: 1500, smdSmdClearance: 500 });
  });

  it('ignores an undeclared net in a class, and puts a net of no class in one made from the structure defaults', () => {
    expect(net('Undeclared')).toBeUndefined();
    expect(board.nets.map(({ name, classId }) => [name, board.classes[classId]?.name])).toEqual([
      ['GND', 'Power'], ['SIG', 'Default'], ['LOOSE', 'structure-default'], ['Pour', 'Power'],
    ]);
    expect(board.classes[2]).toEqual({ name: 'structure-default', width: 2000, clearance: 1500, via: 0, vias: [0] });
    expect(board.classes).toHaveLength(3);
  });

  it('cuts the windows out of a plane', () => {
    expect(board.planes.map((plane) => [plane.net, plane.layer])).toEqual([[3, 0], [0, 1]]);
    expect(covers(board.planes[0]?.shape, [1000, -1000], [3000, -3000], [11000, -1000])).toEqual([true, false, false]);
  });

  it('adds no class when every net has one, and takes missing class rules from the structure', () => {
    const { classes } = buildClean(dsn({ network: '(net A) (class C A (circuit (use_via V)))' }));
    expect(classes).toEqual([{ name: 'C', width: 2000, clearance: 2000, via: 0, vias: [0] }]);
  });

  it('keeps a net in the first of two classes, with a warning', () => {
    const network = '(net A) (class C A A (circuit (use_via V))) (class D A (circuit (use_via V)))';
    const built = buildBoard(parse(dsn({ network })));
    expect(built.diagnostics).toMatchObject([{ severity: 'warning', code: 'net-in-two-classes' }]);
    expect(built.board?.nets[0]?.classId).toBe(0);
    expect(outcome(dsn({ network: network.replace('(net A)', '') }))).toEqual([]);
  });

  it('has no smd_smd clearance unless the structure has one', () => {
    expect(buildClean(dsn()).defaults.smdSmdClearance).toBeNull();
  });

  it('accepts a zero default clearance', () => {
    expect(buildClean(dsn({ rule: '(rule (width 6) (clearance 0))' })).defaults).toMatchObject({ width: 60, clearance: 0 });
  });
});

describe('layer roles', () => {
  it.each([
    ['signal', 'signal', true],
    ['jumper', 'jumper', true],
    ['power-without-plane', 'power', true],
    ['power-with-plane', 'power', false],
  ])('role-%s.dsn: a %s layer, routable: %s', (fixture, type, routable) => {
    expect(buildClean(readFixture(`model/build/role-${fixture}.dsn`)).layers).toEqual([
      { id: 0, name: 'F.Cu', type: 'signal', routable: true },
      { id: 1, name: 'Inner', type, routable },
      { id: 2, name: 'B.Cu', type: 'signal', routable: true },
    ]);
  });
});

describe('outline and keepouts', () => {
  const board = buildClean(readFixture('model/build/keepouts.dsn'));

  it('the outline is everything outside the even-odd fill of both boundary paths', () => {
    const { outline } = board;
    expect(outline?.enforced).toBe(true);
    expect(outline?.shape.skeleton).toMatchObject({ kind: 'region', inverted: true, rings: { length: 2 } });
    expect(covers(outline?.shape, [5000, -5000], [15000, -15000], [60000, -5000])).toEqual([false, true, true]);
  });

  it('a board without a boundary has no outline', () => {
    expect(buildClean(dsn()).outline).toBeNull();
  });

  it('a keepout on signal is a cutout', () => {
    expect(board.cutouts).toHaveLength(1);
    expect(board.cutouts[0]?.exemptNet).toBeNull();
    expect(covers(board.cutouts[0]?.shape, [1900, -1100], [1100, -1900])).toEqual([true, false]);
  });

  it('a keepout on a layer blocks wires and vias there, outside its window; a via_keepout blocks vias', () => {
    expect(board.ruleAreas.map(({ layer, blocks, enforced }) => ({ layer, blocks, enforced }))).toEqual([
      { layer: 1, blocks: 'wires-and-vias', enforced: true },
      { layer: 0, blocks: 'vias', enforced: true },
    ]);
    expect(covers(board.ruleAreas[0]?.shape, [4000, -2000], [6000, -4000], [2000, -2000])).toEqual([true, false, false]);
    expect(covers(board.ruleAreas[1]?.shape, [30900, -1100], [30100, -1900])).toEqual([true, false]);
  });

  it('the image keepout circles of all layers at one position are one hole', () => {
    expect(board.holes).toEqual([
      { shape: circle({ x: 300000, y: -300000 }, 11000), exemptNet: null },
      { shape: circle({ x: 290000, y: -270000 }, 5000.5), exemptNet: null },
      { shape: circle({ x: 400000, y: -300000 }, 11000), exemptNet: null },
      { shape: circle({ x: 370000, y: -290000 }, 5000.5), exemptNet: null },
    ]);
  });

  it('the larger of two circles at one position is the hole', () => {
    const placement = '(component I (place H 0 0 front 0))';
    for (const [first, second] of [[500, 700], [700, 500]]) {
      const library = `(image I (keepout "" (circle F ${first})) (keepout "" (circle B ${second})))`;
      expect(buildClean(dsn({ placement, library })).holes).toEqual([{ shape: circle({ x: 0, y: 0 }, 3500), exemptNet: null }]);
    }
  });
});

describe('input wiring', () => {
  const board = buildClean(readFixture('model/build/wiring.dsn'));
  const points = (...coordinates: readonly (readonly [number, number])[]): Point[] => coordinates.map(([x, y]) => ({ x, y }));

  it('keeps every wire at its own width, whatever its type', () => {
    expect(board.classes[0]?.width).toBe(2000);
    expect(board.wiring.wires).toEqual([
      // Finer than a unit: 20000.5 and 30001.5 are ties, rounded to the even neighbour.
      { net: 0, layer: 0, width: 2500, points: points([10000, -10000], [20000, -10000], [30002, -20000]), origin: 'input' },
      { net: 0, layer: 1, width: 2000, points: points([10000, -10000], [20000, -10000]), origin: 'input' },
      { net: 0, layer: 1, width: 1500, points: points([50000, -50000], [60000, -50000]), origin: 'input' },
      { net: null, layer: 0, width: 1000, points: points([70000, -50000], [80000, -50000]), origin: 'input' },
    ]);
  });

  it('keeps every via with its own padstack; an undeclared net becomes a net without pads', () => {
    expect(board.vias).toEqual([{ name: 'Via', diameter: 6000, layers: [0, 1] }, { name: 'Old', diameter: 9000, layers: [0, 1] }]);
    expect(board.wiring.vias).toEqual([
      { net: 0, at: { x: 30002, y: -20000 }, via: 0, origin: 'input' },
      { net: 1, at: { x: 90000, y: -90000 }, via: 1, origin: 'input' },
      { net: null, at: { x: 95000, y: -95000 }, via: 0, origin: 'input' },
    ]);
    expect(board.nets[1]).toMatchObject({ name: 'Elsewhere', pads: [] });
  });

  it('is empty without wiring', () => {
    expect(buildClean(dsn()).wiring).toEqual(EMPTY_WIRING);
  });
});

describe('header', () => {
  it('keeps the id and the host', () => {
    const { id, host } = buildClean(readFixture('model/build/pads.dsn'));
    expect({ id, host }).toEqual({ id: 'pads.dsn', host: { cad: "KiCad's Pcbnew", version: '10.0.8' } });
    expect(buildClean(dsn()).host).toStrictEqual({});
  });

  it('gives the same board for the same text', () => {
    const text = readFixture('model/build/nets.dsn');
    expect(buildBoard(parse(text))).toStrictEqual(buildBoard(parse(text)));
  });
});

describe('numbers out of bounds', () => {
  const LAST = '3355443.1'; // 2^25 - 1 units
  const FIRST_BAD = '3355443.2'; // 2^25 units
  const pad = (place: string, pin = '0 0', shape = '(circle F 100)') => ({
    placement: `(component I (place A ${place} front 0))`,
    library: `(image I (pin P 1 ${pin})) (padstack P (shape ${shape}))`,
  });
  const area = (x: string): string => `(polygon F 0 0 0 ${x} 0 0 100)`;
  const cases: Readonly<Record<string, (x: string) => string>> = {
    'a wire point': (x) => dsn({ wiring: `(wire (path F 100 0 0 0 ${x}))` }),
    'a via': (x) => dsn({ wiring: `(via V ${x} 0)` }),
    'a boundary point': (x) => dsn({ structure: `(boundary (path pcb 0 0 0 ${x} 0 0 100))` }),
    'a plane point': (x) => dsn({ structure: `(plane N ${area(x)})` }),
    'a window point': (x) => dsn({ structure: `(plane N ${area('100')} (window ${area(x)}))` }),
    'a keepout point': (x) => dsn({ structure: `(keepout "" ${area(x)})` }),
    'a placement': (x) => dsn(pad(`${x} 0`)),
    'a pin': (x) => dsn(pad('0 0', `0 ${x}`)),
    'a pad shape': (x) => dsn(pad('0 0', '0 0', `(circle F 100 ${x} 0)`)),
  };

  it.each(Object.entries(cases))('%s: the last valid coordinate and the first bad one, on both sides of 0', (_, text) => {
    for (const sign of ['', '-']) {
      expect(outcome(text(sign + LAST))).toEqual([]);
      const codes = new Set(outcome(text(sign + FIRST_BAD)));
      expect(codes).toEqual(new Set(['error number-out-of-bounds']));
    }
  });

  it('a pad that only its placement moves out of bounds', () => {
    for (const position of ['2000000 0', '-2000000 0', '0 2000000', '0 -2000000']) {
      expect(new Set(outcome(dsn(pad(position, position))))).toEqual(new Set(['error number-out-of-bounds']));
    }
  });

  it('a hole that only its placement moves out of bounds', () => {
    const library = '(image I (keepout "" (circle F 100 2000000 0)))';
    expect(outcome(dsn({ placement: '(component I (place A 2000000 0 front 0))', library }))).toEqual(['error number-out-of-bounds']);
  });

  it('a rotation', () => {
    expect(outcome(dsn({ placement: '(component I (place A 0 0 front 1e9))', library: '(image I)' }))).toEqual(['error number-out-of-bounds']);
  });
});

describe('inconsistent documents', () => {
  const image = '(image I (pin V 1 0 0))';
  const place = '(component I (place A 0 0 front 0))';

  it.each([
    ['unknown-layer', dsn({ wiring: '(wire (path X 100 0 0 1 1))' })],
    ['unknown-layer', dsn({ structure: '(plane N (polygon X 0 0 0 9 0 0 9))' })],
    ['unknown-layer', dsn({ structure: '(keepout "" (polygon X 0 0 0 9 0 0 9))' })],
    ['unknown-layer', dsn({ library: '(padstack P (shape (circle X 100)))' })],
    ['unknown-image', dsn({ placement: place })],
    ['unknown-padstack', dsn({ library: '(image I (pin X 1 0 0))' })],
    ['unknown-padstack', dsn({ vias: '(via V X)' })],
    ['unknown-padstack', dsn({ wiring: '(via X 0 0)' })],
    ['no-via', dsn({ vias: '', network: '(net N)' })],
    ['missing-default-rule', dsn({ rule: '' })],
    ['missing-default-rule', dsn({ rule: '(rule (clearance 200))' })],
    ['missing-default-rule', dsn({ rule: '(rule (width 200) (clearance 50 (type smd_smd)))' })],
    ['negative-length', dsn({ rule: '(rule (width 200) (clearance -1))' })],
    ['negative-length', dsn({ wiring: '(wire (path F -100 0 0 1 1))' })],
    ['negative-length', dsn({ library: '(padstack P (shape (circle F -100)))' })],
    ['duplicate-component', dsn({ library: image, placement: '(component I (place A 0 0 front 0) (place A 9 0 front 0))' })],
    ['duplicate-pin', dsn({ library: '(image I (pin V 1 0 0) (pin V 1 9 0))' })],
    ['duplicate-image', dsn({ library: image + image })],
    ['duplicate-padstack', dsn({ library: '(padstack P) (padstack P)' })],
    ['pin-in-two-nets', dsn({ library: image, placement: place, network: '(net M (pins A-1)) (net N (pins A-1))' })],
  ])('%s (case %#)', (code, text) => {
    expect(outcome(text)).toEqual([`error ${code}`]);
  });

  it('duplicate-layer', () => {
    const text = dsn({ layers: '(layer F (type signal)) (layer B (type signal)) (layer B (type signal))', vias: '' });
    expect(outcome(text)).toEqual(['error duplicate-layer']);
  });

  it('reports every error, after the warnings of the unsupported constructs', () => {
    const text = dsn({ library: '(padstack P (attach on))', placement: place, wiring: '(wire (path X 100 0 0 1 1))' });
    expect(outcome(text)).toEqual(['warning unsupported-attach', 'error unknown-layer', 'error unknown-image']);
  });
});

describe('wire and oval shapes', () => {
  it('an oval whose ends snap to one point is a circle', () => {
    const library = '(image I (pin P 1 0 0)) (padstack P (shape (path F 100 0 0 0.04 0)) (shape (path B 100 0 0 0.2 0)))';
    const { pads } = buildClean(dsn({ placement: '(component I (place A 0 0 front 0))', library }));
    expect(pads[0]?.copper.map(({ shape }) => shape)).toEqual([circle({ x: 0, y: 0 }, 500), capsule({ x: 0, y: 0 }, { x: 2, y: 0 }, 500)]);
  });
});
