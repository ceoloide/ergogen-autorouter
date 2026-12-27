import { describe, expect, it } from 'vitest';
import { autoroute, type RuleOptions, verifySes } from '../../../src/index.js';
import { type DruOutcome, kicadDruToRuleOptions, parseKicadDru } from '../../../src/kicad/dru.js';
import { loadBoard } from '../../../src/model/load.js';
import { readFixture } from '../../helpers/fixtures.js';

type Lowered = ReturnType<typeof kicadDruToRuleOptions>;

/** The result for rules that hold no syntax error. */
function lower(text: string): Lowered & { options: RuleOptions } {
  const result = kicadDruToRuleOptions(text);
  expect(result.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
  if (result.options === undefined) throw new Error('no options');
  return { ...result, options: result.options };
}

/** One rule with one constraint; `clauses` go before the constraint. */
const one = (constraint: string, clauses = ''): string => `(version 1)\n(rule r ${clauses}\n  (constraint ${constraint}))`;

/** The outcome and approximation of the one constraint of `one(…)`, with the codes of its diagnostics. */
function judged(constraint: string, clauses = ''): [DruOutcome['outcome'], boolean, string[]] {
  const { outcomes, diagnostics } = lower(one(constraint, clauses));
  const [outcome] = outcomes;
  if (outcome === undefined || outcomes.length !== 1) throw new Error('expected one outcome');
  return [outcome.outcome, outcome.approximated, diagnostics.map(({ code }) => code)];
}

const condition = (text: string): string => `(condition "${text}")`;

function syntaxError(text: string): { message: string; line: number | undefined } {
  const { options, outcomes, diagnostics } = kicadDruToRuleOptions(text);
  expect(options).toBeUndefined();
  expect(outcomes).toEqual([]);
  expect(diagnostics.map(({ severity, code }) => [severity, code])).toEqual([['error', 'dru-syntax']]);
  const [diagnostic] = diagnostics;
  return { message: diagnostic?.message ?? '', line: diagnostic?.pos?.line };
}

describe('grammar', () => {
  it('reads version, rules, clauses and # comments', () => {
    const { rules, diagnostics } = parseKicadDru(`# a comment
(version 1) # another
(rule "Outer \\"wide\\""   # the name may be quoted and escaped
  (layer outer) (severity warning)
  (condition "A.Net_Name == '#1'")  # a comment, but not in the string
  (constraint track_width (min 0.2mm) (opt 0.25mm) (max 1mm))
  (constraint disallow via))
(rule bare (constraint clearance (min 1)))`);
    expect(diagnostics).toEqual([]);
    expect(rules).toEqual([
      {
        name: 'Outer "wide"',
        layer: 'outer',
        severity: 'warning',
        condition: { kind: 'unknown' },
        constraints: [
          { type: 'track_width', min: { text: '0.2mm', units: 2000 }, max: { text: '1mm', units: 10_000 }, pos: { line: 6, column: 3 } },
          { type: 'disallow', pos: { line: 7, column: 3 } },
        ],
        pos: { line: 3, column: 1 },
      },
      { name: 'bare', constraints: [{ type: 'clearance', min: { text: '1', units: 10_000 }, pos: { line: 8, column: 12 } }], pos: { line: 8, column: 1 } },
    ]);
  });

  it('reads the condition as a predicate', () => {
    const { rules } = parseKicadDru(one('clearance (min 1mm)', condition("A.Type == 'Via'")));
    expect(rules?.[0]?.condition).toEqual({ kind: 'match', item: 'A', property: 'Type', value: 'Via', equal: true });
  });

  it('takes a version, a condition, a layer and a severity as optional, and a blank condition as none', () => {
    const { rules } = parseKicadDru('(rule r (condition " ") (constraint clearance (min 1mm)))');
    expect(rules).toEqual([{ name: 'r', constraints: [expect.objectContaining({ type: 'clearance' })], pos: { line: 1, column: 1 } }]);
  });

  it.each([
    ['0.25mm', 250],
    ['.25', 250],
    ['10mil', 254],
    ['6mil', 152.4],
    ['0.01in', 254],
    ['127um', 127],
    ['+3mm', 3000],
  ])('reads %s as %d µm', (text, um) => {
    expect(lower(one(`clearance (min ${text})`)).options).toEqual({ minimums: { clearance: um } });
  });

  it('rounds a length up to 0.1 µm, so that a lowered minimum never falls below the rule', () => {
    expect(lower(one('clearance (min 0.12301mm)')).options).toEqual({ minimums: { clearance: 123.1 } });
    expect(lower(one('clearance (min 0.1mil)')).options).toEqual({ minimums: { clearance: 2.6 } });
  });

  it('drops an opt value, which sets no bound', () => {
    expect(lower(one('clearance (opt 0.5mm)'))).toEqual({
      options: {},
      outcomes: [{ rule: 'r', constraint: 'clearance', outcome: 'ignored', approximated: false }],
      diagnostics: [],
    });
  });

  it('takes values in other units for types that are never lowered', () => {
    expect(parseKicadDru(one('track_angle (min 45deg)')).diagnostics).toEqual([]);
    expect(parseKicadDru(one('via_count (max 2)')).diagnostics).toEqual([]);
  });

  it.each([
    ['(version 1', '"(version" is never closed', 1],
    ['(version 1))', '")" without a matching "("', 1],
    ['(version 2)', 'unsupported version "2"', 1],
    ['(version 1)\n(version 1)', 'unexpected "(version"', 2],
    ['(version 1)\n(rules)', 'unexpected "(rules"', 2],
    ['(rule (constraint clearance (min 1mm)))', 'a rule must start with its name', 1],
    ['(rule r)', 'rule "r" has no constraint', 1],
    ['(rule r x (constraint clearance (min 1mm)))', 'unexpected "x" in rule "r"', 1],
    ['(rule r\n(foo) (constraint clearance (min 1mm)))', 'unexpected "(foo" in rule "r"', 2],
    ['(rule r (layer outer) (layer inner) (constraint clearance (min 1mm)))', 'rule "r" has two "(layer"', 1],
    ['(rule r (condition "A" "B") (constraint clearance (min 1mm)))', '"(condition" takes exactly one value', 1],
    ['(rule r (severity fatal) (constraint clearance (min 1mm)))', 'unknown severity "fatal"', 1],
    ['(rule r (condition "A.Type = 1") (constraint clearance (min 1mm)))', 'condition, at character 8: unexpected character "="', 1],
    ['(rule r (constraint "clearance" (min 1mm)))', 'a constraint must start with its type', 1],
    ['(rule r (constraint clearance (min 1mm) (min 2mm)))', '"clearance" has two "(min"', 1],
    ['(rule r (constraint clearance (min)))', '"(min" takes exactly one value', 1],
    ['(rule r (constraint clearance (min 1 mm)))', '"(min" takes exactly one value', 1],
    ['(rule r (constraint clearance (min abc)))', '"abc" is not a number', 1],
    ['(rule r (constraint clearance (min 1e3mm)))', '"1e3mm" is not a number', 1],
    ['(rule r (constraint hole_size (min 5deg)))', '"5deg" is not a length in mm, mil, in or um', 1],
    ['(rule r (constraint edge_clearance (min 4000mm)))', '"4000mm" is out of range', 1],
  ])('rejects %j with dru-syntax: %s', (text, message, line) => {
    expect(syntaxError(text)).toEqual({ message, line });
  });
});

describe('lowering', () => {
  it('maps each constraint type of the table to its target', () => {
    expect(lower(one('clearance (min 0.2mm)')).options).toEqual({ minimums: { clearance: 200 } });
    expect(lower(one('track_width (min 0.2mm)')).options).toEqual({ minimums: { width: 200 } });
    expect(lower(one('via_diameter (min 0.5mm)')).options).toEqual({ minimums: { viaDiameter: 500 } });
    expect(lower(one('hole_size (min 0.3mm)')).options).toEqual({ minimums: { viaDrill: 300 } });
    expect(lower(one('edge_clearance (min 0.5mm)')).options).toEqual({ edgeClearance: 500 });
    expect(lower(one('hole_clearance (min 0.25mm)')).options).toEqual({ holeClearance: 250 });
  });

  it('takes the largest bound per target, from rules in any order', () => {
    const text = `(version 1)
(rule a (constraint clearance (min 0.2mm)) (constraint edge_clearance (min 0.3mm)))
(rule b (constraint clearance (min 0.25mm)) (constraint edge_clearance (min 0.1mm)))
(rule c (constraint clearance (min 0.15mm)))`;
    expect(lower(text).options).toEqual({ edgeClearance: 300, minimums: { clearance: 250 } });
  });

  it('lowers no bound that is not positive', () => {
    expect(lower(one('edge_clearance (min 0mm)'))).toEqual({
      options: {},
      outcomes: [{ rule: 'r', constraint: 'edge_clearance', outcome: 'applied', approximated: false }],
      diagnostics: [],
    });
    expect(lower(one('clearance (min -0.1mm)')).options).toEqual({});
  });

  it('lowers hole_size of vias only, and hole_clearance only where the hole may be unplated', () => {
    expect(lower(one('hole_size (min 0.3mm)', condition("A.Type == 'Pad'"))).options).toEqual({});
    expect(lower(one('hole_clearance (min 0.3mm)', condition("A.Pad_Type == 'Through-hole'"))).options).toEqual({});
    // B may be an unplated pad whose hole is near the via.
    expect(lower(one('hole_clearance (min 0.3mm)', condition("A.Type == 'Via'"))).options).toEqual({ holeClearance: 300 });
    expect(lower(one('hole_clearance (min 0.3mm)', condition("A.Pad_Type == 'NPTH, mechanical'"))).options).toEqual({ holeClearance: 300 });
  });

  it('does not hold vias to a rule for unplated holes', () => {
    const unplated = condition('!A.isPlated()');
    expect(lower(one('hole_size (min 0.5mm)', unplated)).options).toEqual({});
    expect(lower(one('hole_size (min 0.3mm)', condition('A.isPlated()'))).options).toEqual({ minimums: { viaDrill: 300 } });
    expect(lower(one('hole_clearance (min 0.3mm)', condition("!A.isPlated() && B.Type == 'Track'"))).options).toEqual({ holeClearance: 300 });
    expect(lower(one('hole_clearance (min 0.3mm)', condition("A.isPlated() && B.Type == 'Track'"))).options).toEqual({});
  });

  it('gives an empty object for a file without rules', () => {
    expect(kicadDruToRuleOptions('# nothing\n(version 1)\n')).toEqual({ options: {}, outcomes: [], diagnostics: [] });
    expect(kicadDruToRuleOptions('')).toEqual({ options: {}, outcomes: [], diagnostics: [] });
  });
});

describe('outcomes', () => {
  it('applies each type of the table that holds for every track or via it may concern', () => {
    expect(judged('clearance (min 0.2mm)')).toEqual(['applied', false, []]);
    expect(judged('track_width (min 0.2mm)')).toEqual(['applied', false, []]);
    expect(judged('via_diameter (min 0.5mm)')).toEqual(['applied', false, []]);
    expect(judged('hole_size (min 0.3mm)')).toEqual(['applied', false, []]);
    expect(judged('hole_size (min 0.3mm)', condition('A.isPlated()'))).toEqual(['applied', false, []]);
    expect(judged('edge_clearance (min 0.3mm)')).toEqual(['applied', false, []]);
    expect(judged('clearance (min 0.2mm)', condition("A.Type == 'Track' && B.Type == 'Pad'"))).toEqual(['applied', false, []]);
  });

  it('applies hole_clearance whose holes are unplated pads, as far as tracks and vias are concerned', () => {
    expect(judged('hole_clearance (min 0.25mm)', condition("A.Pad_Type == 'NPTH, mechanical' && B.Type == 'Track'"))).toEqual(['applied', false, []]);
  });

  it('gives partial for hole_clearance that may also concern a plated hole', () => {
    expect(judged('hole_clearance (min 0.25mm)', condition("A.Pad_Type == 'NPTH, mechanical'"))).toEqual(['partial', false, ['dru-not-enforced']]);
  });

  it('gives partial for a lowered minimum with a maximum', () => {
    const { outcomes, diagnostics, options } = lower(one('track_width (min 0.2mm) (max 2mm)'));
    expect(options).toEqual({ minimums: { width: 200 } });
    expect(outcomes.map(({ outcome }) => outcome)).toEqual(['partial']);
    expect(diagnostics).toEqual([
      { severity: 'warning', code: 'dru-not-enforced', message: 'rule "r": the max of track_width is not checked', pos: { line: 3, column: 3 } },
    ]);
  });

  it('names everything that is not checked in one warning', () => {
    expect(lower(one('hole_clearance (min 0.25mm) (max 1mm)')).diagnostics.map(({ message }) => message)).toEqual([
      'rule "r": hole_clearance to the holes of plated pads and vias and the max of hole_clearance are not checked',
    ]);
  });

  it.each([
    ['hole_clearance on plated pad holes only', 'hole_clearance (min 0.3mm)', condition("A.Pad_Type == 'Through-hole'")],
    ['hole_clearance on via holes only', 'hole_clearance (min 0.3mm)', condition("A.Type == 'Via' && B.Type != 'Pad'")],
    ['annular_width on vias', 'annular_width (min 0.15mm)', ''],
    ['hole_to_hole on vias', 'hole_to_hole (min 0.5mm)', condition("A.Type == 'Via'")],
    ['a maximum alone', 'clearance (max 5mm)', ''],
    ['a known type outside the table', 'connection_width (min 0.2mm)', ''],
    ['a type KiCad does not have', 'teleport_distance (min 1mm)', ''],
    ['a type that is not a length', 'via_count (max 2)', ''],
  ])('gives not-enforced and one warning for %s', (_, constraint, clauses) => {
    const { options, outcomes, diagnostics } = lower(one(constraint, clauses));
    expect(options).toEqual({});
    expect(outcomes.map(({ outcome }) => outcome)).toEqual(['not-enforced']);
    expect(diagnostics.map(({ code, message }) => [code, message.startsWith('rule "r": ')])).toEqual([['dru-not-enforced', true]]);
  });

  it.each([
    ['pad clearance', 'clearance (min 0.2mm)', condition("A.Type == 'Pad' && B.Type == 'Pad'")],
    ['pad drills', 'hole_size (min 0.2mm)', condition("A.Type == 'Pad'")],
    ['unplated drills', 'hole_size (min 0.5mm)', condition('!A.isPlated()')],
    ['a type outside the table on pads', 'connection_width (min 0.2mm)', condition("A.Type == 'Pad' && B.Type == 'Pad'")],
    ['hole_clearance between pads', 'hole_clearance (min 0.3mm)', condition("A.Type == 'Pad' && B.Type == 'Pad'")],
    ['hole_clearance between tracks', 'hole_clearance (min 0.3mm)', condition("A.Type == 'Track' && B.Type == 'Track'")],
    ['track_width of anything but tracks', 'track_width (min 0.2mm)', condition("A.Type != 'Track'")],
  ])('gives input-only for %s', (_, constraint, clauses) => {
    expect(judged(constraint, clauses)).toEqual(['input-only', false, []]);
  });

  it.each([
    ['silk_clearance (min 0.15mm)'],
    ['courtyard_clearance (min 0mm)'],
    ['text_height (min 0.8mm)'],
    ['text_thickness (min 0.15mm)'],
    ['solder_mask_expansion (max 0.1mm)'],
    ['solder_paste_abs_margin (min -0.05mm)'],
    ['solder_paste_rel_margin (min -10%)'],
    ['thermal_relief_gap (min 0.5mm)'],
    ['thermal_spoke_width (min 0.5mm)'],
    ['min_resolved_spokes (min 2)'],
    ['zone_connection solid'],
    ['disallow track via'],
    ['clearance (opt 0.2mm)'],
  ])('ignores %s', (constraint) => {
    expect(judged(constraint)).toEqual(['ignored', false, []]);
  });

  it('marks an outcome approximated by a term it cannot tell or a layer clause', () => {
    expect(judged('clearance (min 0.2mm)', condition("A.NetClass == 'Power'"))).toEqual(['applied', true, []]);
    expect(judged('clearance (min 0.2mm)', '(layer outer)')).toEqual(['applied', true, []]);
    expect(judged('track_width (min 0.2mm)', condition("B.Type == 'Pad'"))).toEqual(['applied', true, []]);
    expect(judged('annular_width (min 0.2mm)', condition("A.Net == B.Net"))).toEqual(['not-enforced', true, ['dru-not-enforced']]);
    // A term that cannot matter for a track or via does not approximate.
    expect(judged('hole_size (min 0.2mm)', condition("A.Type == 'Via' || A.Type == 'Zone'"))).toEqual(['applied', false, []]);
    expect(judged('clearance (min 0.2mm)', `(layer outer) ${condition("A.Type == 'Pad' && B.Type == 'Pad'")}`)).toEqual(['input-only', false, []]);
  });

  it('gives one outcome per constraint, in order', () => {
    const { outcomes } = lower(`(version 1)
(rule a (constraint clearance (min 0.2mm)) (constraint silk_clearance (min 0.1mm)))
(rule b (constraint annular_width (min 0.1mm)))`);
    expect(outcomes).toEqual([
      { rule: 'a', constraint: 'clearance', outcome: 'applied', approximated: false },
      { rule: 'a', constraint: 'silk_clearance', outcome: 'ignored', approximated: false },
      { rule: 'b', constraint: 'annular_width', outcome: 'not-enforced', approximated: false },
    ]);
  });
});

describe('named fixtures', () => {
  it("lowers Corney's five rule shapes to no option: four input-only, one not-enforced, one warning", () => {
    const { options, outcomes, diagnostics } = lower(readFixture('kicad/dru/corney-shapes.kicad_dru'));
    expect(options).toEqual({});
    expect(outcomes).toEqual([
      { rule: 'SMD pads apart', constraint: 'clearance', outcome: 'input-only', approximated: false },
      { rule: 'Plated hole to copper', constraint: 'hole_clearance', outcome: 'not-enforced', approximated: false },
      { rule: 'Plated annular ring', constraint: 'annular_width', outcome: 'input-only', approximated: false },
      { rule: 'Pad holes apart', constraint: 'hole_to_hole', outcome: 'input-only', approximated: false },
      { rule: 'Unplated drill', constraint: 'hole_size', outcome: 'input-only', approximated: false },
    ]);
    expect(diagnostics).toEqual([
      {
        severity: 'warning',
        code: 'dru-not-enforced',
        message: 'rule "Plated hole to copper": hole_clearance to the holes of plated pads and vias is not checked',
        pos: { line: 9, column: 3 },
      },
    ]);
  });

  it('lowers an unconditioned hole_clearance (min 0.25mm) to { holeClearance: 250 }, partial', () => {
    const { options, outcomes, diagnostics } = lower('(version 1)\n(rule hole (constraint hole_clearance (min 0.25mm)))');
    expect(options).toEqual({ holeClearance: 250 });
    expect(outcomes).toEqual([{ rule: 'hole', constraint: 'hole_clearance', outcome: 'partial', approximated: false }]);
    expect(diagnostics.map(({ code }) => code)).toEqual(['dru-not-enforced']);
  });

  const jlcpcb = readFixture('kicad/dru/jlcpcb-style.kicad_dru');
  const JLCPCB_OPTIONS: RuleOptions = {
    edgeClearance: 300,
    holeClearance: 254,
    minimums: { width: 127, clearance: 152.4, viaDiameter: 450, viaDrill: 300 },
  };

  it('lowers a JLCPCB-style file to a pinned object', () => {
    const { options, outcomes, diagnostics } = lower(jlcpcb);
    expect(options).toEqual(JLCPCB_OPTIONS);
    expect(outcomes.map(({ rule, constraint, outcome, approximated }) => `${rule} / ${constraint}: ${outcome}${approximated ? ' ~' : ''}`)).toEqual([
      'Track width / track_width: applied',
      'Copper clearance / clearance: applied',
      'Outer clearance / clearance: applied ~',
      'Pad to pad / clearance: input-only',
      'Via size / via_diameter: applied',
      'Via drill / hole_size: partial',
      'Plated drill / hole_size: input-only',
      'Board edge / edge_clearance: applied',
      'Hole to copper / hole_clearance: partial',
      'Holes apart / hole_to_hole: not-enforced',
      'Silkscreen / silk_clearance: ignored',
    ]);
    expect(diagnostics.map(({ message }) => message)).toEqual([
      'rule "Via drill": the max of hole_size is not checked',
      'rule "Hole to copper": hole_clearance to the holes of plated pads and vias is not checked',
      'rule "Holes apart": hole_to_hole is not checked',
    ]);
  });

  it('routes and verifies a board clean under the JLCPCB-style options', { timeout: 120_000 }, async () => {
    const dsn = readFixture('router/overrides/input-vias.dsn');
    const { board } = loadBoard(dsn, JLCPCB_OPTIONS);
    expect(board.classes.map(({ width, clearance }) => [width, clearance])).toEqual([[2500, 2000]]);
    const result = await autoroute(dsn, JLCPCB_OPTIONS);
    expect([result.status, result.report.unrouted, result.report.routerIntroduced]).toEqual(['complete', 0, []]);
    expect(verifySes(dsn, result.ses, JLCPCB_OPTIONS)).toEqual(result.report);
  });
});
