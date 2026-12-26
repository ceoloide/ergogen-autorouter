import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AutorouteOptions, type RuleOptions, autoroute } from '../../src/index.js';
import { KICAD_DEFAULT_RULES, applySesToKicadPcb, kicadDruToRuleOptions, kicadPcbToDsn, kicadProToRuleOptions, mergeRuleOptions } from '../../src/kicad/index.js';
import { withoutTimings } from '../helpers/result.js';
import { board } from '../kicad/import/helpers.js';
import { CompiledPackage } from './compile.js';

// The board of the import tests: nets A, B and C to route, A from F.Cu to B.Cu through a via.
const PCB = board('names');
const CODES_PCB = board('codes');
const NO_OUTLINE = PCB.replace(/\t\(gr_rect[\s\S]*?\(layer "Edge.Cuts"\)\n\t\)\n/, '');
const ZONE = PCB.replace(/\)\s*$/, '\t(zone (layer "B.Cu") (polygon (pts (xy 1 1) (xy 29 1) (xy 29 19))))\n)\n');

const DRU = '(version 1)\n(rule "Via size" (constraint via_diameter (min 0.7mm)))\n(rule "Hole to copper" (constraint hole_clearance (min 0.3mm)))\n';
const DRU_RULES = kicadDruToRuleOptions(DRU).options;

/** What `kicad route` must write: export, `autoroute` and apply, all with the same rules. */
async function routed(pcb: string, rules: RuleOptions, options: AutorouteOptions = {}): Promise<string> {
  const { ses } = await autoroute(kicadPcbToDsn(pcb), { ...rules, ...options });
  return applySesToKicadPcb(pcb, ses, rules);
}

let compiled: CompiledPackage;

beforeAll(() => {
  compiled = new CompiledPackage();
  compiled.write('board.kicad_pcb', PCB);
  compiled.write('codes.kicad_pcb', CODES_PCB);
  compiled.write('no-outline.kicad_pcb', NO_OUTLINE);
  compiled.write('zone.kicad_pcb', ZONE);
  compiled.write('rules.kicad_dru', DRU);
  compiled.write('bad.kicad_dru', '(version 1)\n(rule "Open"');
  compiled.write('via-800.json', JSON.stringify({ minimums: { viaDiameter: 800 } }));
  compiled.write('class-via.json', JSON.stringify({ allNetClasses: { via: { diameter: 800, drill: 400 } } }));
});

afterAll(() => {
  compiled.remove();
});

describe('kicad export', { timeout: 30_000 }, () => {
  it('writes the DSN of kicadPcbToDsn and prints the warnings', () => {
    expect(compiled.run(['kicad', 'export', 'board.kicad_pcb', '-o', 'board.dsn'])).toEqual({ status: 0, stdout: '', stderr: '' });
    expect(compiled.read('board.dsn')).toBe(kicadPcbToDsn(PCB));
    const { status, stderr } = compiled.run(['kicad', 'export', 'no-outline.kicad_pcb', '-o', 'no-outline.dsn']);
    expect(status).toBe(0);
    expect(stderr).toMatch(/^warning kicad-outline-missing: /);
    expect(compiled.read('no-outline.dsn')).toBe(kicadPcbToDsn(NO_OUTLINE));
  });

  it('prints the errors and exits with 2, without a DSN, for a board it cannot export', () => {
    const { status, stdout, stderr } = compiled.run(['kicad', 'export', 'zone.kicad_pcb', '-o', 'zone.dsn']);
    expect({ status, stdout }).toEqual({ status: 2, stdout: '' });
    expect(stderr).toMatch(/^error kicad-zone-unsupported: /m);
    expect(() => compiled.read('zone.dsn')).toThrow('ENOENT');
  });
});

describe('kicad route', { timeout: 30_000 }, () => {
  it('equals export, autoroute and apply with KiCad\'s defaults, and exits like route', async () => {
    const { status, stdout, stderr } = compiled.run(['kicad', 'route', 'board.kicad_pcb', '-o', 'routed.kicad_pcb']);
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stdout).toMatch(/^complete, stopped by: converged\nunrouted connections: 0\nexpanded nodes: \d+\n$/);
    expect(compiled.read('routed.kicad_pcb')).toBe(await routed(PCB, KICAD_DEFAULT_RULES));
    // The board with a net table gets its tracks with net codes.
    expect(compiled.run(['kicad', 'route', 'codes.kicad_pcb', '-o', 'codes.routed.kicad_pcb']).status).toBe(0);
    expect(compiled.read('codes.routed.kicad_pcb')).toBe(await routed(CODES_PCB, KICAD_DEFAULT_RULES));
  });

  it.each([
    ['the .kicad_dru over KiCad\'s defaults', ['--dru', 'rules.kicad_dru'], mergeRuleOptions(KICAD_DEFAULT_RULES, DRU_RULES), '0.7'],
    ['--rules over the .kicad_dru', ['--dru', 'rules.kicad_dru', '--rules', 'via-800.json'], mergeRuleOptions(KICAD_DEFAULT_RULES, DRU_RULES, { minimums: { viaDiameter: 800 } }), '0.8'],
    [
      'the rule flags over --rules',
      ['--dru', 'rules.kicad_dru', '--rules', 'via-800.json', '--edge-clearance', '300', '--hole-clearance', '260'],
      { edgeClearance: 300, holeClearance: 260, minimums: { viaDiameter: 800 } },
      '0.8',
    ],
  ])('layers %s', async (_case, flags, rules, viaSize) => {
    const { status, stderr } = compiled.run(['kicad', 'route', 'board.kicad_pcb', '-o', 'layered.kicad_pcb', ...flags]);
    expect(status).toBe(0);
    expect(stderr).toContain('warning dru-not-enforced: 3:');
    const written = compiled.read('layered.kicad_pcb');
    expect(written).toBe(await routed(PCB, rules));
    expect(written).toContain(`(size ${viaSize}) (drill 0.3)`);
  });

  it('takes the flags of route and prints the result as JSON with --json', async () => {
    const { status, stdout } = compiled.run(['kicad', 'route', 'board.kicad_pcb', '-o', 'json.kicad_pcb', '--seed', '3', '--layer-direction', 'F.Cu=horizontal', '--json']);
    expect(status).toBe(0);
    const options = { seed: 3, layerDirections: { 'F.Cu': 'horizontal' } } as const;
    const { ses, ...result } = await autoroute(kicadPcbToDsn(PCB), { ...KICAD_DEFAULT_RULES, ...options });
    expect(withoutTimings(JSON.parse(stdout))).toEqual(withoutTimings(result));
    expect(compiled.read('json.kicad_pcb')).toBe(applySesToKicadPcb(PCB, ses, KICAD_DEFAULT_RULES));
  });

  it('writes what it has and exits with 1 when a connection is missing', () => {
    // Nothing on a 30 × 20 mm board is 20 mm away from its edge.
    const { status, stdout } = compiled.run(['kicad', 'route', 'board.kicad_pcb', '-o', 'partial.kicad_pcb', '--edge-clearance', '20000']);
    expect(status).toBe(1);
    expect(stdout).toContain('partial, stopped by: converged\nunrouted connections: 3\n');
    expect(compiled.read('partial.kicad_pcb')).toBe(PCB);
  });
});

describe('kicad apply', { timeout: 30_000 }, () => {
  it('splices an SES routed with the same rules, which reach the board it is read against', async () => {
    const rules = mergeRuleOptions(KICAD_DEFAULT_RULES, { allNetClasses: { via: { diameter: 800, drill: 400 } } });
    const { ses } = await autoroute(kicadPcbToDsn(PCB), rules);
    compiled.write('class-via.ses', ses);
    expect(compiled.run(['kicad', 'apply', 'board.kicad_pcb', 'class-via.ses', '-o', 'applied.kicad_pcb', '--rules', 'class-via.json'])).toEqual({
      status: 0,
      stdout: '',
      stderr: '',
    });
    const applied = compiled.read('applied.kicad_pcb');
    expect(applied).toBe(applySesToKicadPcb(PCB, ses, rules));
    expect(applied).toContain('(size 0.8) (drill 0.4)');
    // Without the class override, the board has no padstack for the vias of the SES.
    const { status } = compiled.run(['kicad', 'apply', 'board.kicad_pcb', 'class-via.ses', '-o', 'unknown-via.kicad_pcb']);
    expect(status).toBe(2);
    expect(() => compiled.read('unknown-via.kicad_pcb')).toThrow('ENOENT');
  });

  it('refuses an SES that is not for the board, such as one applied to its own output', () => {
    compiled.run(['kicad', 'export', 'board.kicad_pcb', '-o', 'apply.dsn']);
    compiled.run(['route', 'apply.dsn', '-o', 'apply.ses', '--edge-clearance', '500', '--hole-clearance', '250']);
    expect(compiled.run(['kicad', 'apply', 'board.kicad_pcb', 'apply.ses', '-o', 'once.kicad_pcb']).status).toBe(0);
    const { status, stderr } = compiled.run(['kicad', 'apply', 'once.kicad_pcb', 'apply.ses', '-o', 'twice.kicad_pcb']);
    expect(status).toBe(2);
    expect(stderr).toContain('KicadPcbError: the protected items of the SES are not the tracks of the board');
  });
});

describe('kicad dru', () => {
  it('prints the outcome of every constraint and the options, the warnings on stderr', () => {
    expect(compiled.run(['kicad', 'dru', 'rules.kicad_dru'])).toEqual({
      status: 0,
      stdout: [
        'applied: via_diameter of rule "Via size"',
        'partial: hole_clearance of rule "Hole to copper"',
        'options: {"holeClearance":300,"minimums":{"viaDiameter":700}}',
        '',
      ].join('\n'),
      stderr: 'warning dru-not-enforced: 3:24: rule "Hole to copper": hole_clearance to the holes of plated pads and vias is not checked\n',
    });
  });

  it('prints the result of kicadDruToRuleOptions with --json', () => {
    const { status, stdout } = compiled.run(['kicad', 'dru', 'rules.kicad_dru', '--json']);
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual(kicadDruToRuleOptions(DRU));
  });

  it('exits with 2 for a file that cannot be read, and so do route and apply with it', () => {
    const { status, stderr } = compiled.run(['kicad', 'dru', 'bad.kicad_dru']);
    expect(status).toBe(2);
    expect(stderr).toMatch(/^error dru-syntax: /);
    const routing = compiled.run(['kicad', 'route', 'board.kicad_pcb', '-o', 'bad-dru.kicad_pcb', '--dru', 'bad.kicad_dru']);
    expect(routing.status).toBe(2);
    expect(routing.stderr).toContain('Error: --dru bad.kicad_dru cannot be read');
    expect(() => compiled.read('bad-dru.kicad_pcb')).toThrow('ENOENT');
  });
});

describe('kicad project rules', { timeout: 30_000 }, () => {
  const project = JSON.stringify({
    board: { design_settings: { rules: { min_via_diameter: 0.9, min_via_annular_width: 0.1, min_copper_edge_clearance: 0.4 } } },
    net_settings: {
      classes: [
        { name: 'Power', track_width: 0.32, via_diameter: 0.65, via_drill: 0.35 },
        { name: 'Signal', clearance: 0.21 }, { name: 'Unused', track_width: 0.3 },
      ],
      netclass_assignments: { A: ['Power', 'Signal'] },
    },
  });
  const source = 'project.kicad_pcb';
  const pro = 'project.kicad_pro';

  beforeAll(() => {
    compiled.write(source, PCB);
    compiled.write(pro, project);
    compiled.write('bad.kicad_pro', '{');
    compiled.write('bad.kicad_pcb', PCB);
    compiled.write('large-edge.json', JSON.stringify({ edgeClearance: 20000, minimums: { viaDiameter: 800 } }));
  });

  it('prints standalone options and diagnostics as text or JSON', () => {
    const expected = kicadProToRuleOptions(project);
    const { status, stdout, stderr } = compiled.run(['kicad', 'pro', pro]);
    expect(status).toBe(0);
    expect(stdout).toBe(`options: ${JSON.stringify(expected.options)}\n`);
    expect(stderr).toMatch(/^warning pro-not-enforced: .*min_via_annular_width/);
    const json = compiled.run(['kicad', 'pro', pro, '--json']);
    expect(json.status).toBe(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual(expected);
    const bad = compiled.run(['kicad', 'pro', 'bad.kicad_pro']);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toMatch(/^error pro-syntax:/);
  });

  it.each([
    ['a sibling project', source, []],
    ['an explicit project instead of a broken sibling', 'bad.kicad_pcb', ['--pro', pro]],
  ] as const)('uses %s once on export, route and apply', async (_case, pcb, flags) => {
    const dsn = kicadPcbToDsn(PCB, { project });
    const rules = { ...KICAD_DEFAULT_RULES, edgeClearance: 400, minimums: { viaDiameter: 900 } };
    const { ses } = await autoroute(dsn, rules);
    compiled.write('project.ses', ses);
    const applied = applySesToKicadPcb(PCB, ses, rules, { project });
    expect(applied).toContain('(size 0.9) (drill 0.35)');
    expect(applied).toContain('(width 0.32)');
    for (const command of ['export', 'route', 'apply']) {
      const out = `project-${command}.out`;
      const args = command === 'apply' ? ['project.ses'] : [];
      const { status, stderr } = compiled.run(['kicad', command, pcb, ...args, ...flags, '-o', out]);
      expect(status).toBe(0);
      expect(stderr.match(/warning pro-not-enforced:/g)).toHaveLength(1);
      expect(stderr).not.toContain('rule-class-unknown');
      expect(compiled.read(out)).toBe(command === 'export' ? dsn : applied);
    }
  });

  it('layers the project, --dru, --rules and individual flags in that order', () => {
    const route = (...flags: string[]) => compiled.run(['kicad', 'route', source, '-o', 'layered-project.kicad_pcb', '--dru', 'rules.kicad_dru', ...flags]);
    expect(route().status).toBe(0);
    expect(compiled.read('layered-project.kicad_pcb')).toContain('(size 0.7) (drill 0.35)');
    expect(route('--rules', 'large-edge.json').status).toBe(1);
    expect(compiled.read('layered-project.kicad_pcb')).toBe(PCB);
    expect(route('--rules', 'large-edge.json', '--edge-clearance', '300').status).toBe(0);
    expect(compiled.read('layered-project.kicad_pcb')).toContain('(size 0.8) (drill 0.35)');
  });

  it.each(['export', 'route', 'apply'])('rejects invalid or missing projects without writing output on %s', (command) => {
    compiled.write('invalid-project.ses', '');
    const args = command === 'apply' ? ['invalid-project.ses'] : [];
    for (const [pcb, flags, message] of [
      ['bad.kicad_pcb', [], 'error pro-syntax:'],
      [source, ['--pro', 'bad.kicad_pro'], 'error pro-syntax:'],
      [source, ['--pro', 'missing.kicad_pro'], 'ENOENT'],
    ] as const) {
      const out = `invalid-project-${command}.out`;
      const { status, stderr } = compiled.run(['kicad', command, pcb, ...args, ...flags, '-o', out]);
      expect(status).toBe(2);
      expect(stderr).toContain(message);
      expect(() => compiled.read(out)).toThrow('ENOENT');
    }
  });
});

describe('kicad usage', () => {
  it.each([
    ['no command', [], 'UsageError: kicad needs one of these commands: export, apply, route, dru, pro'],
    ['an unknown command', ['import'], 'UsageError: kicad needs one of these commands'],
    ['export without -o', ['export', 'board.kicad_pcb'], 'UsageError: kicad export takes one .kicad_pcb file'],
    ['apply without the SES', ['apply', 'board.kicad_pcb', '-o', 'x.kicad_pcb'], 'UsageError: kicad apply takes a .kicad_pcb file and an SES file'],
    ['route with two boards', ['route', 'board.kicad_pcb', 'codes.kicad_pcb', '-o', 'x.kicad_pcb'], 'UsageError: kicad route takes one .kicad_pcb file'],
    ['route with a flag of bench', ['route', 'board.kicad_pcb', '-o', 'x.kicad_pcb', '--repeat', '2'], 'UsageError'],
    ['pro without a file', ['pro'], 'UsageError: kicad pro takes one .kicad_pro file'],
    ['dru without a file', ['dru'], 'UsageError: kicad dru takes one .kicad_dru file'],
  ])('exits with 2 for %s', (_case, args, message) => {
    const { status, stdout, stderr } = compiled.run(['kicad', ...args]);
    expect({ status, stdout }).toEqual({ status: 2, stdout: '' });
    expect(stderr).toContain(message);
  });

  it('lists the five kicad commands and the two bench commands of KiCad', () => {
    const { stderr } = compiled.run(['kicad']);
    expect(stderr.match(/--pro <file.kicad_pro>/g)).toHaveLength(3);
    expect(stderr).toContain('.kicad_pro, --dru, --rules, the other rule flags');
    for (const command of ['kicad export <board.kicad_pcb>', 'kicad apply <board.kicad_pcb>', 'kicad route <board.kicad_pcb>', 'kicad dru <rules.kicad_dru>', 'kicad pro <project.kicad_pro>', 'bench kicad-export', 'bench kicad-roundtrip']) {
      expect(stderr).toContain(`ergogen-autorouter ${command}`);
    }
  });
});

describe('bench kicad-roundtrip', { timeout: 60_000 }, () => {
  const bench = (...args: string[]) => compiled.run(['bench', 'kicad-roundtrip', '--ergogen-bench-dir', 'ergogen', ...args]);

  beforeAll(() => {
    const boards = { good: PCB, codes: CODES_PCB, zone: ZONE, projected: PCB };
    compiled.write('ergogen/boards/catalog.json', JSON.stringify({
      boards: [
        { board_id: 'good', priority: 'required-goal' },
        { board_id: 'codes', priority: 'required-goal' },
        { board_id: 'zone', priority: 'corpus-diy' },
        { board_id: 'projected', priority: 'corpus-harvest' },
      ],
    }));
    compiled.write(
      'ergogen/boards/groups.json',
      JSON.stringify({
        schema_version: 1,
        groups: {
          goal: { title: 'Goal', category: 'feature', boards: ['good', 'codes'] },
          projected: { title: 'Projected', category: 'feature', boards: ['projected'] },
        },
      }),
    );
    for (const [id, pcb] of Object.entries(boards)) compiled.write(`ergogen/boards/${id}/unrouted.kicad_pcb`, pcb);
    compiled.write(
      'ergogen/boards/good/board.json',
      JSON.stringify({ rule_profile: { edge_clearance_um: 500, hole_clearance_um: 280 }, files: { rules: 'custom.kicad_dru' } }),
    );
    compiled.write('ergogen/boards/good/custom.kicad_dru', DRU);
    compiled.write('ergogen/boards/codes/board.json', '{}');
    compiled.write('ergogen/boards/zone/board.json', '{}');
    compiled.write(
      'ergogen/boards/projected/board.json',
      JSON.stringify({
        rule_profile: { edge_clearance_um: 200, hole_clearance_um: 200 },
        files: { project: 'custom.kicad_pro', rules: 'board.kicad_dru' },
      }),
    );
    compiled.write(
      'ergogen/boards/projected/custom.kicad_pro',
      JSON.stringify({
        board: { design_settings: { rules: { min_copper_edge_clearance: 0.4, min_hole_clearance: 0.25, min_via_diameter: 0.9 } } },
        net_settings: {
          classes: [
            { name: 'Default', track_width: 0.2, clearance: 0.2, via_diameter: 0.6, via_drill: 0.3 },
            { name: 'Power', track_width: 0.32, via_diameter: 0.65, via_drill: 0.35 },
          ],
          netclass_assignments: { A: ['Power'] },
        },
      }),
    );
    compiled.write('ergogen/boards/projected/board.kicad_dru', DRU);
  });

  it('passes boards whose round trip is complete, intact and the same in every run', async () => {
    const { status, stdout } = bench('--ergogen-set', 'goal', '--dru', '--repeat', '2');
    const lines = stdout.split('\n');
    expect(lines[0]).toBe('PASSED good (committed)');
    // KiCad's defaults, then the rule profile, then the board's .kicad_dru.
    expect(lines[1]).toBe('  rules: {"edgeClearance":500,"holeClearance":300,"minimums":{"viaDiameter":700}}, .kicad_dru: applied 1, partial 1');
    expect(lines[2]).toBe('  warnings: dru-not-enforced 1');
    expect(lines[3]).toMatch(/^ {2}routed: complete, 0 unrouted, 0 router-introduced; sha256 [0-9a-f]{64}$/);
    expect(lines[4]).toBe('  pre-existing: none; after the round trip: none');
    // Without board.kicad_dru or a rule profile, KiCad's defaults are the rules.
    expect(lines[5]).toBe('PASSED codes (committed)');
    expect(lines[6]).toBe('  rules: {"edgeClearance":500,"holeClearance":250}');
    expect(lines.slice(-3)).toEqual(['passed: 2 of 2 boards (2 runs each)', 'bench kicad-roundtrip: gate met', '']);
    expect(status).toBe(0);
    const rules = mergeRuleOptions(KICAD_DEFAULT_RULES, { edgeClearance: 500, holeClearance: 280 }, DRU_RULES);
    const written = compiled.read('bench-out/kicad-roundtrip/good.committed.routed.kicad_pcb');
    expect(written).toBe(await routed(PCB, rules));
    expect(compiled.read('bench-out/kicad-roundtrip/repeat-2/good.committed.routed.kicad_pcb')).toBe(written);
    const summary = JSON.parse(compiled.read('bench-out/kicad-roundtrip.json')) as { gateMet: boolean; passed: number; repeat: number };
    expect(summary).toMatchObject({ gateMet: true, passed: 2, repeat: 2 });
  });

  it('puts the flags over the board\'s rules, and reads no .kicad_dru without --dru', () => {
    const { status, stdout } = bench('--board', 'good', '--hole-clearance', '320');
    expect(stdout).toContain('PASSED good (committed)\n  rules: {"edgeClearance":500,"holeClearance":320}\n  routed: ');
    expect(status).toBe(0);
  });

  it('reads files.project from board.json and layers it with rule_profile and --dru', () => {
    const { status, stdout } = bench('--ergogen-set', 'projected', '--dru');
    expect(status).toBe(0);
    expect(stdout).toContain('PASSED projected (committed)\n');
    expect(stdout).toContain('  rules: {"edgeClearance":400,"holeClearance":300,"minimums":{"viaDiameter":700}}, .kicad_dru: applied 1, partial 1\n');
    const written = compiled.read('bench-out/kicad-roundtrip/projected.committed.routed.kicad_pcb');
    expect(written).toContain('(width 0.32)');
    expect(written).toContain('(size 0.7) (drill 0.35)');
  });

  it('fails a partial routing, a board it cannot export and a missing variant, unless only reporting', () => {
    const { status, stdout } = bench('--board', 'good', '--board', 'zone', '--variant', 'both', '--edge-clearance', '20000');
    expect(stdout).toContain('FAILED good (committed): routing is partial, 3 unrouted\n');
    expect(stdout).toMatch(/^FAILED good \(kicad10\): crash: .*ENOENT/m);
    expect(stdout).toContain('FAILED zone (committed): crash: the zone on B.Cu of the board has no net and cannot be exported\n');
    expect(stdout).toContain('passed: 0 of 4 boards (1 runs each)\nbench kicad-roundtrip: gate MISSED\n');
    expect(status).toBe(1);
    expect(() => compiled.read('bench-out/kicad-roundtrip/zone.committed.routed.kicad_pcb')).toThrow('ENOENT');

    const reported = bench('--board', 'zone', '--report-only');
    expect(reported.stdout).toContain('FAILED zone (committed): ');
    expect(reported.stdout).toContain('passed: 0 of 1 boards, not gated (1 runs each)\nbench kicad-roundtrip: gate met\n');
    expect(reported.status).toBe(0);
  });

  it.each([
    ['a PCBench set', ['--set', 'tier-a'], 'kicad-roundtrip routes ergogen-bench boards: use --ergogen-set or --board, not --set'],
    ['no boards', [], 'kicad-roundtrip needs one of --ergogen-set and --board'],
    ['an unknown variant', ['--board', 'good', '--variant', 'kicad9'], '--variant must be committed, kicad10 or both, not "kicad9"'],
    ['no run', ['--board', 'good', '--repeat', '0'], '--repeat must be at least 1'],
    ['a bad length', ['--board', 'good', '--edge-clearance', '1mm'], '--edge-clearance must be a length in µm'],
  ])('rejects %s', (_case, args, message) => {
    const { status, stderr } = bench(...args);
    expect(stderr).toContain(message);
    expect(status).toBe(2);
  });
});
