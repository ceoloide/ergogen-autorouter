import { describe, expect, it } from 'vitest';
import { autoroute, parseDsn, verifySes } from '../../../src/index.js';
import {
  KICAD_DEFAULT_RULES, KicadPcbError, applySesToKicadPcb, convertKicadPcb, kicadDruToRuleOptions,
  kicadPcbToDsn, kicadProToRuleOptions, mergeRuleOptions, parseKicadPro,
} from '../../../src/kicad/index.js';
import { matchesNetPattern, resolveNetClass } from '../../../src/kicad/pro.js';
import { kicadBoard } from '../export/helpers.js';
import { board } from '../import/helpers.js';

const projectText = (net_settings: unknown, rules: unknown = {}) => JSON.stringify({ board: { design_settings: { rules } }, net_settings });
const fallback = { width: 200, clearance: 200, viaDiameter: 600, viaDrill: 300 };

describe('KiCad project rules', () => {
  it('rounds millimetres to 100 nm and reports the unsupported annular minimum', () => {
    const text = projectText({
      classes: [
        { name: 'Default', track_width: 0.199999, clearance: 0.2032, via_diameter: 0.6, via_drill: 0.3 },
        { name: 'Power', track_width: 0.3048, via_diameter: 0.8, via_drill: 0.4 },
        { name: 'Unused' },
      ],
    }, {
      min_copper_edge_clearance: 0.4, min_hole_clearance: 0.22, min_track_width: 0.1, min_clearance: 0.125,
      min_via_diameter: 0.5, min_through_hole_diameter: 0.25, min_via_annular_width: 0.1, min_via_drill: 1,
    });
    const boardRules = { edgeClearance: 400, holeClearance: 220, minimums: { width: 100, clearance: 125, viaDiameter: 500, viaDrill: 250 } };
    expect(parseKicadPro(text).project?.boardRules).toEqual(boardRules);
    const { options, diagnostics } = kicadProToRuleOptions(text);
    expect(options).toEqual({
      ...boardRules,
      allNetClasses: { width: 200, clearance: 203.2, via: { diameter: 600, drill: 300 } },
      netClasses: { Power: { width: 304.8, via: { diameter: 800, drill: 400 } } },
    });
    expect(diagnostics).toMatchObject([{ code: 'pro-not-enforced', severity: 'warning', message: expect.stringContaining('min_via_annular_width') }]);
  });

  it('omits zero, null and sub-unit lengths', () => {
    const text = projectText({ classes: [{ name: 'Default', clearance: null, track_width: 0, via_diameter: 0 }] }, {
      min_hole_clearance: 0, min_copper_edge_clearance: null, min_track_width: 0, min_clearance: 0, min_via_diameter: 0.00001, min_via_annular_width: 0,
    });
    expect(kicadProToRuleOptions(text)).toEqual({ options: {}, diagnostics: [] });
    expect(kicadPcbToDsn(board('names'), { project: text })).toBe(kicadPcbToDsn(board('names')));
  });

  it.each([
    '{', 'null', '[]', '{"board":1}', projectText({}, { min_track_width: '0.2' }), projectText({ classes: {} }),
    projectText({}, { min_copper_edge_clearance: -0.5 }), projectText({ classes: [{ name: 'A', via_drill: -0.3 }] }),
    projectText({ classes: [{ name: 3 }] }), projectText({ classes: [{ name: 'A', priority: false }] }),
    projectText({ classes: [{ name: 'A', via_diameter: 0.4, via_drill: 0.4 }] }),
    projectText({ netclass_assignments: { A: 'Power' } }), projectText({ netclass_patterns: [{ pattern: 1, netclass: 'A' }] }),
  ])('reports pro-syntax for %s', (text) => {
    const diagnostics = [{ severity: 'error', code: 'pro-syntax' }];
    expect(parseKicadPro(text)).toMatchObject({ diagnostics });
    expect(parseKicadPro(text).project).toBeUndefined();
    expect(kicadProToRuleOptions(text)).toMatchObject({ diagnostics });
    expect(kicadProToRuleOptions(text).options).toBeUndefined();
  });

  it('treats prototype keys as ordinary net and class names', () => {
    const text = projectText({
      classes: [{ name: 'constructor', track_width: 0.3 }, { name: '__proto__', clearance: 0.4 }],
      netclass_assignments: { constructor: ['__proto__'], ['__proto__']: ['constructor'] },
    });
    expect(kicadProToRuleOptions(text).options?.netClasses).toEqual({ constructor: { width: 300 }, ['__proto__']: { clearance: 400 } });
    const { project } = parseKicadPro(text);
    expect(resolveNetClass(project, '__proto__', fallback).width).toBe(300);
    expect(resolveNetClass(project, 'constructor', fallback).clearance).toBe(400);
  });
});

describe('net class membership', () => {
  it.each([
    ['/~{RES}', '/~{RES}', true], ['.25', 'x25', false], ['Net-(D1-Pad2)', 'Net-(D1-Pad2)', true],
    ['+3.3V', '+3.3V', true], ['*', 'VCC', true], ['A?C', 'ABC', true], ['A?C', 'AC', false],
    ['A*B*C', 'ABBC', true], ['*A', 'AB', false], ['', '', false], ['', 'A', false],
  ] as const)('matches %s against %s', (pattern, net, expected) => {
    expect(matchesNetPattern(pattern, net)).toBe(expected);
  });

  it('combines matches by priority then code-unit name, inheriting each dimension separately', () => {
    const text = projectText({
      classes: [
        { name: 'Default', priority: 0, track_width: 0.1, via_drill: 0.33, via_diameter: 0.65 },
        { name: 'a', priority: -1, clearance: 0.11 }, { name: 'Z', clearance: 0.12 },
        { name: 'SignalHigh', priority: 1, track_width: 0.22, via_diameter: 0.8 },
        { name: 'Power', priority: 0, track_width: 0.4 },
      ],
      netclass_assignments: { VCC: ['a', 'Z', 'Power', 'Default', 'missing', '', null], GND: null, GND2: '', A: ['missing'], B: ['Default'] },
      netclass_patterns: [{ pattern: 'V*', netclass: 'SignalHigh' }, { pattern: 'VCC', netclass: 'Power' }, { pattern: '', netclass: 'Z' }, { pattern: '*', netclass: '' }],
    });
    const { options, diagnostics } = kicadProToRuleOptions(text);
    expect(diagnostics).toMatchObject([{ code: 'pro-not-enforced', severity: 'warning' }]);
    expect(options?.netClasses?.['SignalHigh']).toEqual({ width: 220 });
    const { project } = parseKicadPro(text);
    expect(project?.patterns).toHaveLength(2);
    expect(resolveNetClass(project, 'VCC', fallback)).toEqual({ name: 'Power,SignalHigh,Z,a', width: 400, clearance: 120, viaDiameter: 800, viaDrill: 330 });
    for (const net of ['GND', 'GND2', 'A', 'B']) {
      expect(resolveNetClass(project, net, fallback)).toEqual({ name: 'kicad_default', width: 100, clearance: 200, viaDiameter: 650, viaDrill: 330 });
    }
  });
});

describe('project-aware DSN and SES', () => {
  const pcb = board('names');
  const project = projectText({
    classes: [
      { name: 'Default', track_width: 0.21, clearance: 0.24, via_diameter: 0.64, via_drill: 0.32 },
      { name: 'Power', priority: 0, track_width: 0.35, via_diameter: 0.8, via_drill: 0.4 },
      { name: 'Signal', clearance: 0.23 }, { name: 'Unused', via_diameter: 1, via_drill: 0.5 },
    ],
    netclass_assignments: { A: ['Power'], B: ['Signal'] },
    netclass_patterns: [{ pattern: 'A*', netclass: 'Signal' }],
  }, { min_copper_edge_clearance: 0.4, min_via_diameter: 0.85 });

  it.each([
    [{ via_diameter: 0.8 }, 'Via[0-1]_800:320_um'],
    [{ via_drill: 0.4 }, 'Via[0-1]_640:400_um'],
  ] as const)('warns only for standalone overrides when a class specifies %j', (dimension, via) => {
    const text = projectText({
      classes: [
        { name: 'Default', via_diameter: 0.64, via_drill: 0.32 },
        { name: 'Power', track_width: 0.35, ...dimension },
      ],
      netclass_assignments: { A: ['Power'] },
    });
    expect(parseKicadPro(text).diagnostics).toEqual([]);
    const converted = convertKicadPcb(pcb, { project: text });
    expect(converted.diagnostics).toEqual([]);
    expect(converted.dsn).toContain(via);
    const { options, diagnostics } = kicadProToRuleOptions(text);
    expect(diagnostics).toMatchObject([{ code: 'pro-not-enforced', severity: 'warning' }]);
    expect(options?.netClasses?.['Power']).toStrictEqual({ width: 350 });
  });

  it('rejects syntax errors and invalid inherited vias before emitting a DSN', () => {
    const invalid = projectText({ classes: [{ name: 'A', via_drill: 0.7 }], netclass_assignments: { A: ['A'] } });
    for (const [text, code] of [['{', 'pro-syntax'], [invalid, 'kicad-pro-via-invalid']] as const) {
      const converted = convertKicadPcb(pcb, { project: text });
      expect(converted.dsn).toBeUndefined();
      expect(converted.diagnostics).toContainEqual(expect.objectContaining({ severity: 'error', code }));
      expect(() => applySesToKicadPcb(pcb, '', {}, { project: text })).toThrow(KicadPcbError);
    }
  });

  it('reports conflicting DSN names instead of assigning the wrong dimensions', () => {
    const conflict = projectText({ classes: [{ name: 'kicad_default', track_width: 0.4 }], netclass_assignments: { A: ['kicad_default'] } });
    const converted = convertKicadPcb(pcb, { project: conflict });
    expect(converted.dsn).toBeUndefined();
    expect(converted.diagnostics).toContainEqual(expect.objectContaining({ severity: 'error', code: 'kicad-pro-class-conflict' }));
  });

  it('emits only populated classes, retaining an empty default for boards with no nets', () => {
    const all = projectText({ classes: [{ name: 'All' }], netclass_patterns: [{ pattern: '*', netclass: 'All' }] });
    const classes = (text: string) => parseDsn(kicadPcbToDsn(text, { project: all })).document?.network.classes;
    expect(classes(pcb)).toMatchObject([{ name: 'All', nets: ['A', 'B', 'C'] }]);
    expect(classes(kicadBoard(''))).toMatchObject([{ name: 'kicad_default', nets: [] }]);
  });

  it('preserves the class partition and via dimensions through routing, DRC and import', async () => {
    const dsn = kicadPcbToDsn(pcb, { project });
    const { document } = parseDsn(dsn);
    const via = 'Via[0-1]_640:320_um';
    expect(document?.structure).toMatchObject({ vias: [via], rule: { width: '210', clearances: [{ value: '240' }, { type: 'smd_smd', value: '60' }] } });
    expect(document?.network.classes).toEqual([
      { name: 'kicad_default', nets: ['C'], useVia: [via], rule: { width: '210', clearances: [{ value: '240' }] } },
      { name: 'Power,Signal', nets: ['A'], useVia: ['Via[0-1]_800:400_um'], rule: { width: '350', clearances: [{ value: '230' }] } },
      { name: 'Signal', nets: ['B'], useVia: [via], rule: { width: '210', clearances: [{ value: '230' }] } },
    ]);
    expect(document?.library.padstacks.map(({ id }) => id).filter((id) => id.startsWith('Via'))).toEqual([via, 'Via[0-1]_800:400_um', 'Via[0-1]_600:300_um']);
    const pro = parseKicadPro(project).project?.boardRules;
    const dru = kicadDruToRuleOptions('(version 1) (rule "via" (constraint via_diameter (min 0.75mm)))').options;
    const rules = mergeRuleOptions(KICAD_DEFAULT_RULES, pro, dru, { minimums: { viaDiameter: 700 } });
    expect(rules).toEqual({ edgeClearance: 400, holeClearance: 250, minimums: { viaDiameter: 700 } });
    const { ses, status } = await autoroute(dsn, rules);
    expect(status).toBe('complete');
    expect(verifySes(dsn, ses, rules)).toMatchObject({ unrouted: 0, preExisting: [], routerIntroduced: [] });
    const result = applySesToKicadPcb(pcb, ses, rules, { project });
    expect(result).toContain('(size 0.8) (drill 0.4)');
    expect(result).toContain('(width 0.35)');
  });
});
