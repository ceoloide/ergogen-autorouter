import { describe, expect, it } from 'vitest';
import { parseDsn } from '../../../src/dsn/parse.js';
import { buildBoard } from '../../../src/model/build-board.js';
import { UNSUPPORTED } from '../../../src/model/unsupported.js';
import { type Sections, dsn, outcome, parse } from './dsn.js';

const padstack = (shapes: string): Sections => ({ library: `(padstack P ${shapes})` });
const viaPadstack = (shapes: string): Sections => ({ vias: '(via V P)', ...padstack(shapes) });
const square = '0 0 9 0 9 9 0 9';

/** For each row of the table: its severity, and documents that contain the construct once and nothing else unusual. */
const EXAMPLES: Readonly<Record<string, readonly [severity: 'error' | 'warning', ...documents: Sections[]]>> = {
  'unsupported-control': ['warning', { structure: '(control (via_at_smd on))' }],
  'unsupported-grid': ['warning', { structure: '(grid via 100)' }],
  'unsupported-via-rule': ['warning', { network: '(via_rule R V)' }],
  'unsupported-fromto': ['error', { network: '(net N (fromto A-1 B-1))' }],
  'unsupported-order': ['error', { network: '(net N (order A-1 B-1))' }],
  'unsupported-qarc': [
    'error',
    { structure: '(boundary (qarc pcb 0 0 0 9 9 0 9))' },
    { wiring: '(wire (qarc F 100 0 0 9 9 0 9))' },
    padstack('(shape (qarc F 100 0 0 9 9 0 9))'),
  ],
  'unsupported-polyline-path': ['error', { wiring: '(wire (polyline_path F 100 0 0 9 9))' }],
  'unsupported-bend-keepout': ['error', { structure: `(bend_keepout "" (polygon F 0 ${square}))` }],
  'unsupported-conductor': ['error', { library: '(image I (conductor (path F 100 0 0 9 9)))' }],
  'unsupported-via-keepout': ['error', { wiring: '(via_keepout "" (circle F 100))' }],
  'unsupported-wire-keepout': ['error', { wiring: '(wire_keepout "" (circle F 100))' }],
  'unsupported-via': ['error', { library: '(image I (via V 0 0))' }],
  'unsupported-unit': [
    'error',
    { units: '(resolution mil 10) (unit um)' },
    { units: '(resolution um 100) (unit um)' },
    { units: '(resolution um 10) (unit mm)' },
  ],
  'unsupported-layer-type': ['error', { layers: '(layer F (type signal)) (layer B (type mixed))' }],
  'unsupported-area-shape': [
    'error',
    { structure: '(boundary (circle pcb 100))' },
    { structure: `(boundary (path pcb 10 ${square}))` },
    { structure: '(boundary (path pcb 0 0 0 9 9 0 0))' },
    { structure: `(plane N (path F 0 ${square}))` },
    { structure: `(plane N (polygon F 10 ${square}))` },
    { structure: `(plane N (polygon F 0 ${square}) (window (circle F 1)))` },
    { structure: '(keepout "" (circle F 100))' },
    { structure: '(via_keepout "" (polygon F 0 0 0 9 9))' },
    { structure: '(wire_keepout "" (circle F 100))' },
  ],
  'unsupported-pad-shape': [
    'error',
    padstack('(shape (path F 100 0 0 9 0 9 9))'),
    padstack('(shape (path F 100 0 0))'),
    padstack(`(shape (polygon F 10 ${square}))`),
    padstack('(shape (polygon F 0 0 0 9 9))'),
  ],
  'unsupported-image-keepout': [
    'error',
    { library: '(image I (keepout "" (circle F 100) (window (circle F 10))))' },
    { library: `(image I (keepout "" (path F 0 ${square})))` },
    { library: `(image I (keepout "" (polygon F 10 ${square})))` },
    { library: '(image I (keepout "" (polygon F 0 0 0 9 9)))' },
    { library: `(image I (keepout "" (polygon F 0 ${square}) (window (circle F 1))))` },
    { library: '(image I (via_keepout "" (circle F 100) (window (circle F 10))))' },
    { library: `(image I (via_keepout "" (path F 0 ${square})))` },
    { library: `(image I (wire_keepout "" (path F 0 ${square})))` },
  ],
  'unsupported-wire-shape': ['error', { wiring: `(wire (polygon F 0 ${square}))` }, { wiring: '(wire (path F 100 0 0))' }],
  'unsupported-via-padstack': [
    'error',
    viaPadstack(''),
    viaPadstack('(shape (circle F 600))'),
    viaPadstack('(shape (circle F 600)) (shape (circle F 600))'),
    viaPadstack('(shape (circle F 600)) (shape (circle B 600)) (shape (circle B 600))'),
    viaPadstack('(shape (circle F 600)) (shape (circle B 700))'),
    viaPadstack('(shape (circle F 600)) (shape (circle B 600 0 100))'),
    viaPadstack('(shape (circle F 600)) (shape (rect B -300 -300 300 300))'),
    viaPadstack('(shape (rect F -300 -300 300 300)) (shape (circle B 600))'),
    viaPadstack('(shape (circle F 0)) (shape (circle B 0))'),
    viaPadstack('(shape (circle F 1e9)) (shape (circle B 1e9))'),
    { ...padstack('(shape (circle F 600))'), network: '(class C (circuit (use_via P)))' },
    { ...padstack('(shape (circle F 600))'), wiring: '(via P 0 0)' },
  ],
  'unsupported-attach': ['warning', padstack('(attach on)')],
  'unsupported-use-via': ['warning', { network: '(class C)' }],
  'unsupported-clearance-type': [
    'warning',
    { rule: '(rule (width 200) (clearance 200) (clearance 50 (type smd_smd)) (clearance 100 (type wire_via)))' },
    { network: '(class C (circuit (use_via V)) (rule (clearance 50 (type smd_smd))))' },
  ],
};

describe('the table of unsupported constructs', () => {
  it('has the rows below and no others', () => {
    expect(UNSUPPORTED.map(({ code, severity }) => [code, severity])).toEqual(Object.entries(EXAMPLES).map(([code, [severity]]) => [code, severity]));
  });

  it.each(UNSUPPORTED.map(({ code }) => code))('%s is reported once for each example, and nothing else is', (code) => {
    const [severity, ...documents] = EXAMPLES[code] ?? ['error'];
    expect(documents.length).toBeGreaterThan(0);
    for (const sections of documents) expect(outcome(dsn(sections)), JSON.stringify(sections)).toEqual([`${severity} ${code}`]);
  });

  it('says where a keyword is', () => {
    const { diagnostics } = buildBoard(parse(dsn({ structure: '\n (grid via 100)' })));
    expect(diagnostics).toEqual([
      {
        severity: 'warning',
        code: 'unsupported-grid',
        message: '"(grid" is not supported: routing is not restricted to it',
        path: 'pcb/structure/grid',
        pos: { line: 3, column: 2 },
      },
    ]);
  });

  it('matches only the last element of a keyword path', () => {
    const text = dsn({ structure: '(grid (control on))', network: '(net N (grid_order 1))' });
    expect(outcome(text)).toEqual(['warning unsupported-grid']);
  });

  it('leaves any other unknown keyword to the warning of the parser', () => {
    const text = dsn({ structure: '(flip_style mirror_first)' });
    expect(parseDsn(text).diagnostics).toMatchObject([{ severity: 'warning', code: 'unknown-keyword' }]);
    expect(outcome(text)).toEqual([]);
  });

  it('gives a class every via that it names, the first as its primary via, and that of the structure if it names none', () => {
    const library = '(padstack W (shape (circle F 800)) (shape (circle B 800)))';
    const { board } = buildBoard(parse(dsn({ library, network: '(class C (circuit (use_via W V))) (class D)' })));
    expect(board?.classes.map(({ via }) => board.vias[via]?.name)).toEqual(['W', 'V']);
    expect(board?.classes.map(({ vias }) => vias.map((id) => board.vias[id]?.name))).toEqual([['W', 'V'], ['V']]);
  });

  it.each([
    ['a resolution written as a fraction', { units: '(resolution um 10.0) (unit um)' }],
    ['a rectangular boundary', { structure: '(boundary (rect pcb 0 0 9 9))' }],
    ['float residue in a via centre and an equal diameter written differently', viaPadstack('(shape (circle F 600 0 -1.13687e-13)) (shape (circle B 600.0))')],
    ['a padstack on one layer that is not a via', padstack('(shape (circle F 600)) (attach off)')],
    ['image keepouts and via_keepouts that are circles or areas', { library: `(image I (keepout "" (rect F 0 0 9 9)) (keepout "" (polygon signal 0 ${square}) (window (rect signal 1 1 2 2))) (via_keepout "" (circle B 100)) (via_keepout "" (polygon F 0 ${square})))` }],
  ])('accepts %s', (_, sections) => {
    expect(outcome(dsn(sections))).toEqual([]);
  });
});
