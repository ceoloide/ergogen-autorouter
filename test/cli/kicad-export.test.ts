import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { kicadPcbToDsn } from '../../src/kicad/export.js';
import { CompiledPackage } from './compile.js';

// A synthetic board: plated and surface pads, an unplated hole, a track and a via inside a rectangle. Net B has
// one connection to route.
const pcb = (padX = '0', extra = ''): string => `(kicad_pcb (version 20260206) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (footprint "Test:Part" (layer "F.Cu") (at 20 20 15)
    (property "Reference" "U1" (at 0 0) (layer "F.SilkS"))
    (pad "1" thru_hole circle (at ${padX} 0 15) (size 1.6 1.6) (drill 0.8) (layers "*.Cu") (net "A"))
    (pad "2" smd roundrect (at 3 0 15) (size 1.2 0.8) (roundrect_rratio 0.25) (layers "F.Cu") (net "B"))
    (pad "3" smd rect (at 6 0 15) (size 1 1) (layers "F.Cu") (net "B"))
    (pad "" np_thru_hole circle (at 0 4 15) (size 2 2) (drill 2) (layers "*.Cu")))
  (segment (start 20 20) (end 10 20) (width 0.25) (layer "F.Cu") (net "A"))
  (via (at 10 20) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "A"))
  (gr_rect (start 0 0) (end 40 40) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  ${extra}
)
`;

/** KiCad 10 names itself and writes unplated holes larger by the hole clearance: 2 mm + 2 × 0.25 mm. */
const asKicad10 = (dsn: string): string =>
  dsn.replace('(space_in_quoted_tokens on)', '(space_in_quoted_tokens on)\n    (host_cad "KiCad\'s Pcbnew")\n    (host_version "10.0.9")').replaceAll('(circle F.Cu 2000 ', '(circle F.Cu 2500 ').replaceAll('(circle B.Cu 2000 ', '(circle B.Cu 2500 ');

describe('bench kicad-export', () => {
  let compiled: CompiledPackage;
  const bench = (...args: string[]) => compiled.run(['bench', 'kicad-export', '--ergogen-bench-dir', 'ergogen', ...args]);
  const board = (id: string, files: Readonly<Record<string, string>>): void => {
    for (const [name, text] of Object.entries(files)) compiled.write(`ergogen/boards/${id}/${name}`, text);
  };

  beforeAll(() => {
    compiled = new CompiledPackage();
    const entries = [
      ['same', 'required-goal'],
      ['kicad10', 'required-goal'],
      ['plane', 'required-goal'],
      ['moved', 'ergogen-corpus'],
      ['zone', 'ergogen-corpus'],
      ['holed', 'ergogen-corpus'],
      ['filled', 'ergogen-corpus'],
      ['no-net', 'ergogen-corpus'],
    ].map(([board_id, priority]) => ({ board_id, priority }));
    compiled.write('ergogen/boards/catalog.json', JSON.stringify({ boards: entries }));
    const reference = kicadPcbToDsn(pcb());
    board('same', { 'unrouted.kicad_pcb': pcb(), 'unrouted.dsn': reference });
    board('kicad10', { 'unrouted.kicad_pcb': pcb(), 'unrouted.kicad10.kicad_pcb': pcb(), 'unrouted.dsn': asKicad10(reference) });
    board('moved', { 'unrouted.kicad_pcb': pcb('0.01'), 'unrouted.dsn': reference });
    // A triangular plane, with a hole or not. In `zone`, the reference's plane is 20 µm wider; in `holed` and `filled`,
    // only one side has the hole.
    const zone = (x: string, hole = ''): string => `(zone (net "A") (layer "B.Cu") (polygon (pts (xy 1 1) (xy ${x} 1) (xy ${x} 39))) ${hole})`;
    const hole = '(polygon (pts (xy 30 5) (xy 35 5) (xy 35 10)))';
    board('plane', { 'unrouted.kicad_pcb': pcb('0', zone('39', hole)), 'unrouted.dsn': kicadPcbToDsn(pcb('0', zone('39', hole))) });
    board('zone', { 'unrouted.kicad_pcb': pcb('0', zone('39')), 'unrouted.dsn': kicadPcbToDsn(pcb('0', zone('39.02'))) });
    board('holed', { 'unrouted.kicad_pcb': pcb('0', zone('39', hole)), 'unrouted.dsn': kicadPcbToDsn(pcb('0', zone('39'))) });
    board('filled', { 'unrouted.kicad_pcb': pcb('0', zone('39')), 'unrouted.dsn': kicadPcbToDsn(pcb('0', zone('39', hole))) });
    board('no-net', { 'unrouted.kicad_pcb': pcb('0', '(zone (layer "B.Cu") (polygon (pts (xy 1 1) (xy 39 1) (xy 39 39))))'), 'unrouted.dsn': reference });
  });
  afterAll(() => compiled.remove());

  it('passes the boards whose export matches the reference, KiCad 10 holes and planes included', () => {
    const { status, stdout } = bench('--ergogen-set', 'required');
    expect(stdout).toBe(
      [
        'PASSED same (committed)',
        '  unrouted: 1, the reference 1',
        '  pre-existing: none, the reference none',
        'PASSED kicad10 (committed)',
        '  unrouted: 1, the reference 1',
        '  pre-existing: none, the reference none',
        'PASSED plane (committed)',
        '  unrouted: 1, the reference 1',
        '  pre-existing: none, the reference none',
        'passed: 3 of 3 boards',
        'bench kicad-export: gate met',
        '',
      ].join('\n'),
    );
    expect(status).toBe(0);
    const summary = JSON.parse(compiled.read('bench-out/kicad-export.json')) as { gateMet: boolean; passed: number };
    expect(summary).toMatchObject({ gateMet: true, passed: 3 });
  });

  it('fails a board whose pad moved, those whose plane differs by more than 10 µm or by a hole, and one with a zone it cannot export', () => {
    const { status, stdout } = bench('--ergogen-set', 'secondary');
    expect(stdout).toContain('FAILED moved (committed): pads: pad "1" of "U1" at (20.0097, 19.9974) mm has no counterpart of the same net and copper\n');
    const planes = 'planes: the plane of net A on B.Cu has no counterpart of the same area\n  planes: the reference\'s plane of net A on B.Cu has no counterpart\n';
    expect(stdout).toContain(`FAILED zone (committed): ${planes}`);
    expect(stdout).toContain(`FAILED holed (committed): ${planes}`);
    expect(stdout).toContain(`FAILED filled (committed): ${planes}`);
    expect(stdout).toContain('FAILED no-net (committed): kicad-zone-unsupported: the zone on B.Cu of the board has no net and cannot be exported\n');
    expect(stdout).toContain('passed: 0 of 5 boards\nbench kicad-export: gate MISSED\n');
    expect(status).toBe(1);
  });

  it('compares both variants, and fails a variant that is missing', () => {
    const { status, stdout } = bench('--board', 'kicad10', '--board', 'same', '--variant', 'both');
    expect(stdout).toContain('PASSED kicad10 (committed)\n');
    expect(stdout).toContain('PASSED kicad10 (kicad10)\n');
    expect(stdout).toContain('PASSED same (committed)\n');
    expect(stdout).toMatch(/^FAILED same \(kicad10\): /m);
    expect(stdout).toContain('passed: 3 of 4 boards\n');
    expect(status).toBe(1);
  });

  it.each([
    ['a PCBench set', ['--set', 'tier-a'], 'kicad-export compares ergogen-bench boards: use --ergogen-set or --board, not --set'],
    ['no boards', [], 'kicad-export needs one of --ergogen-set and --board'],
    ['a set and boards', ['--ergogen-set', 'all', '--board', 'same'], 'kicad-export needs one of --ergogen-set and --board'],
    ['an unknown variant', ['--ergogen-set', 'all', '--variant', 'kicad9'], '--variant must be committed, kicad10 or both, not "kicad9"'],
  ])('rejects %s', (_, args, message) => {
    const { status, stderr } = bench(...args);
    expect(stderr).toContain(message);
    expect(status).toBe(2);
  });
});
