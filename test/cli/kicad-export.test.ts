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
      ['moved', 'corpus-split'],
      ['zone', 'corpus-split'],
      ['holed', 'corpus-split'],
      ['filled', 'corpus-split'],
      ['no-net', 'corpus-split'],
      ['project', 'corpus-harvest'],
      ['unexplained', 'corpus-harvest'],
      ['composite', 'corpus-diy'],
      ['undefined-class', 'corpus-diy'],
      ['adhesive', 'corpus-diy'],
      ['square-adhesive', 'corpus-diy'],
      ['slot', 'corpus-diy'],
      ['wide-slot', 'corpus-diy'],
    ].map(([board_id, priority]) => ({ board_id, priority }));
    compiled.write('ergogen/boards/catalog.json', JSON.stringify({ boards: entries }));
    compiled.write(
      'ergogen/boards/groups.json',
      JSON.stringify({ schema_version: 1, groups: { goal: { title: 'Goal', category: 'feature', boards: ['same', 'kicad10', 'plane'] } } }),
    );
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
    // KiCad 10 writes the net class and the hole clearance of the project file: tracks of 0.25 mm, vias with a 0.4 mm
    // drill, and unplated holes larger by 2 × 0.3 mm. The board has no via, whose padstack would be renamed.
    const vialess = pcb().replace(/ *\(via .*\n/, '');
    const fromProject = kicadPcbToDsn(vialess)
      .replace('(space_in_quoted_tokens on)', '(space_in_quoted_tokens on)\n    (host_cad "KiCad\'s Pcbnew")\n    (host_version "10.0.9")')
      .replaceAll('(width 200)', '(width 250)')
      .replaceAll('600:300', '600:400')
      .replaceAll(/\(circle ([FB])\.Cu 2000 /g, '(circle $1.Cu 2600 ');
    const project = (width: number): string =>
      JSON.stringify({
        board: { design_settings: { rules: { min_hole_clearance: 0.3 } } },
        net_settings: { classes: [{ name: 'Default', track_width: width, clearance: 0.2, via_diameter: 0.6, via_drill: 0.4 }] },
      });
    board('project', {
      'board.json': JSON.stringify({ files: { project: 'custom.kicad_pro' } }),
      'unrouted.kicad_pcb': vialess,
      'custom.kicad_pro': project(0.25),
      'unrouted.dsn': fromProject,
    });
    board('unexplained', { 'unrouted.kicad_pcb': vialess, 'unrouted.kicad_pro': project(0.3), 'unrouted.dsn': fromProject });

    // KiCad writes the default rule of class Default, with a quarter of its clearance between SMD pads, and a class for
    // the nets of each set of classes: Power,Default where Power leaves its clearance to Default, and POWER,Default for
    // a class that nets are assigned to but the file does not define. The class Spare has no nets and is not written.
    const classes = (power: string): string =>
      asKicad10(kicadPcbToDsn(vialess))
        .replace('(clearance 200)\n      (clearance 50 (type smd_smd))', '(clearance 250)\n      (clearance 62.5 (type smd_smd))')
        .replace(
          '    (padstack Via[0-1]_600:300_um',
          '    (padstack Via[0-1]_700:400_um\n      (shape (circle F.Cu 700))\n      (shape (circle B.Cu 700))\n      (attach off)\n    )\n    (padstack Via[0-1]_600:300_um',
        )
        .replace(
          /    \(class kicad_default [\s\S]*?\n    \)\n/,
          `    (class ${power} A (circuit (use_via Via[0-1]_700:400_um)) (rule (width 350) (clearance 250)))\n` +
            '    (class POWER,Default B (circuit (use_via Via[0-1]_600:300_um)) (rule (width 200) (clearance 250)))\n',
        );
    const classProject = JSON.stringify({
      board: { design_settings: { rules: { min_hole_clearance: 0.25 } } },
      net_settings: {
        classes: [
          { name: 'Default', track_width: 0.2, clearance: 0.25, via_diameter: 0.6, via_drill: 0.3 },
          { name: 'Power', track_width: 0.35, via_diameter: 0.7, via_drill: 0.4 },
          { name: 'Spare', track_width: 0.5, clearance: 0.5, via_diameter: 0.8, via_drill: 0.4 },
        ],
        netclass_patterns: [{ netclass: 'Power', pattern: 'A' }],
        netclass_assignments: { B: ['POWER'] },
      },
    });
    board('composite', { 'unrouted.kicad_pcb': vialess, 'unrouted.kicad_pro': classProject, 'unrouted.dsn': classes('Power,Default') });
    board('undefined-class', { 'unrouted.kicad_pcb': vialess, 'unrouted.kicad_pro': classProject, 'unrouted.dsn': classes('Battery,Default') });

    // KiCad 10 writes a round pad without copper or drill as a hole of drill 0, larger by the hole clearance: as a hole of
    // 0.5 mm. It does not write other pads without copper. Here on a turned footprint.
    const cutout = (pad: string): string => `(footprint "Test:Cutout" (layer "F.Cu") (at 30 30 90) (property "Reference" "CS1" (at 0 0) (layer "F.SilkS")) ${pad})`;
    const adhesive = (shape: string): string => pcb('0', cutout(`(pad "" smd ${shape} (at 1 2 90) (size 1.7 1.7) (layers "B.Adhes"))`));
    const zeroDrill = asKicad10(kicadPcbToDsn(pcb('0', cutout('(pad "" np_thru_hole circle (at 1 2 90) (size 0.5 0.5) (drill 0.5) (layers "*.Cu"))'))));
    board('adhesive', { 'unrouted.kicad_pcb': adhesive('circle'), 'unrouted.dsn': zeroDrill });
    board('square-adhesive', { 'unrouted.kicad_pcb': adhesive('rect'), 'unrouted.dsn': zeroDrill });

    // KiCad 10 writes an unplated slot of 2 × 1.5 mm that is not a pin as the circle around it, of 2 mm, larger by the
    // hole clearance. In wide-slot, the circle is wider than the slot.
    const slot = pcb('0', cutout('(pad "" np_thru_hole circle (at 1 2 270) (size 1.5 1.5) (drill oval 2 1.5) (layers "*.Cu" "*.Mask"))'));
    const circle = (drill: string): string => kicadPcbToDsn(pcb('0', cutout(`(pad "" np_thru_hole circle (at 1 2) (size ${drill} ${drill}) (drill ${drill}) (layers "*.Cu"))`)));
    board('slot', { 'unrouted.kicad_pcb': slot, 'unrouted.dsn': asKicad10(circle('2')) });
    board('wide-slot', { 'unrouted.kicad_pcb': slot, 'unrouted.dsn': asKicad10(circle('2.4').replaceAll(/\(circle ([FB])\.Cu 2400 /g, '(circle $1.Cu 2900 ')) });
  });
  afterAll(() => compiled.remove());

  it('passes the boards whose export matches the reference, KiCad 10 holes and planes included', () => {
    const { status, stdout } = bench('--ergogen-set', 'goal');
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
    const { status, stdout } = bench('--ergogen-set', 'split');
    expect(stdout).toContain('FAILED moved (committed): pads: pad "1" of "U1" at (20.0097, 19.9974) mm has no counterpart of the same net and copper\n');
    const planes = 'planes: the plane of net A on B.Cu has no counterpart of the same area\n  planes: the reference\'s plane of net A on B.Cu has no counterpart\n';
    expect(stdout).toContain(`FAILED zone (committed): ${planes}`);
    expect(stdout).toContain(`FAILED holed (committed): ${planes}`);
    expect(stdout).toContain(`FAILED filled (committed): ${planes}`);
    expect(stdout).toContain('FAILED no-net (committed): kicad-zone-unsupported: the zone on B.Cu of the board has no net and cannot be exported\n');
    expect(stdout).toContain('passed: 0 of 5 boards\nbench kicad-export: gate MISSED\n');
    expect(status).toBe(1);
  });

  it("explains the rules and holes of the reference by the project file, but not rules that differ from the project's", () => {
    const { status, stdout } = bench('--ergogen-set', 'harvest');
    expect(stdout).toContain(
      [
        'PASSED project (committed)',
        '  rules: the reference has the net classes of unrouted.kicad_pro, which the .kicad_pcb does not hold',
        '  unrouted: 1, the reference 1',
        '',
      ].join('\n'),
    );
    expect(stdout).toMatch(/^FAILED unexplained \(committed\): rules: \{"defaults":\{"width":2000,/m);
    expect(stdout).toContain('passed: 1 of 2 boards\n');
    expect(status).toBe(1);
  });

  it('explains composite net classes, the SMD clearance and the holes that KiCad writes for pads without copper and slots', () => {
    const { status, stdout } = bench('--ergogen-set', 'diy');
    const rules = '  rules: the reference has the net classes of unrouted.kicad_pro, which the .kicad_pcb does not hold\n';
    expect(stdout).toContain(`PASSED composite (committed)\n${rules}`);
    expect(stdout).toMatch(/^FAILED undefined-class \(committed\): rules: /m);
    expect(stdout).toContain('PASSED adhesive (committed)\n');
    expect(stdout).toContain("FAILED square-adhesive (committed): holes: the reference's hole of radius 250 µm at (32, 29) mm has no counterpart\n");
    expect(stdout).toContain('PASSED slot (committed)\n');
    expect(stdout).toMatch(/^FAILED wide-slot \(committed\): holes: the hole of radius 755 µm at \(32, 28\.75\) mm has no counterpart\n/m);
    expect(stdout).toMatch(/holes: the reference's hole of radius 1450 µm at \(32, 29\) mm has no counterpart\n/);
    expect(stdout).toContain('passed: 3 of 6 boards\n');
    expect(status).toBe(1);
    const { records } = JSON.parse(compiled.read('bench-out/kicad-export.json')) as { records: { board: string; result: { compared: Record<string, number> } }[] };
    const compared = (id: string): Record<string, number> => records.find(({ board: name }) => name === id)?.result.compared ?? {};
    expect(compared('adhesive')).toMatchObject({ 'round pads without copper written as holes of drill 0': 1 });
    expect(compared('slot')).toMatchObject({ 'slots written as the circle around them': 1, holes: 1 });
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
