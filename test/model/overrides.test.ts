import { describe, expect, it } from 'vitest';
import type { Board } from '../../src/model/board.js';
import { applyRuleOverrides, mergeRuleOptions } from '../../src/model/overrides.js';
import { type RuleOptions, resolveRules } from '../../src/model/rules.js';
import { buildClean, dsn } from './build/dsn.js';

const V600 = 'Via[0-1]_600:300_um';
const padstack = (name: string, diameter: number): string => `(padstack ${name} (shape (circle F ${diameter})) (shape (circle B ${diameter})))`;

/** Signal uses a via whose name carries its drill, Power one whose name does not; LOOSE takes the structure default. */
function boardWith(extraVias = '', extraLibrary = ''): Board {
  return buildClean(
    dsn({
      vias: `(via ${V600} Plain ${extraVias})`,
      rule: '(rule (width 200) (clearance 200) (clearance 50 (type smd_smd)))',
      library: `${padstack(V600, 600)} ${padstack('Plain', 500)} ${extraLibrary}`,
      network: `(net SIG) (net PWR) (net LOOSE)
        (class Signal SIG (circuit (use_via ${V600})) (rule (width 250) (clearance 200)))
        (class Power PWR (circuit (use_via Plain)) (rule (width 500) (clearance 300)))`,
      wiring: `(via Plain 0 0 (net PWR)) (via ${V600} 1000 0 (net SIG))`,
    }),
  );
}
const board = boardWith();

/** Each class as name, width, clearance and the name of its via. */
const classesOf = (on: Board): [string, number, number, string | undefined][] =>
  on.classes.map(({ name, width, clearance, via }) => [name, width, clearance, on.vias[via]?.name]);
const codesOf = (options: RuleOptions, on: Board = board): string[] => applyRuleOverrides(on, options).diagnostics.map(({ code }) => code);

describe('applyRuleOverrides', () => {
  it('is the board itself when none of the overrides is set', () => {
    expect(classesOf(board)).toEqual([
      ['Signal', 2500, 2000, V600],
      ['Power', 5000, 3000, 'Plain'],
      ['structure-default', 2000, 2000, V600],
    ]);
    for (const options of [undefined, {}, { edgeClearance: 0, holeClearance: 0, minNeckWidth: 50 }]) {
      const result = applyRuleOverrides(board, options);
      expect(result.board).toBe(board);
      expect(result.diagnostics).toEqual([]);
    }
  });

  it('takes the class rule over allNetClasses over the DSN, then the minimum, also in the structure defaults', () => {
    const { board: on, diagnostics } = applyRuleOverrides(board, {
      allNetClasses: { width: 300, clearance: 150 },
      netClasses: { Power: { width: 600 } },
      minimums: { clearance: 180 },
    });
    expect(classesOf(on)).toEqual([
      ['Signal', 3000, 1800, V600],
      ['Power', 6000, 1800, 'Plain'],
      ['structure-default', 3000, 1800, V600],
    ]);
    expect(on.defaults).toEqual({ width: 3000, clearance: 1800, smdSmdClearance: 500 });
    expect(diagnostics.map(({ code, message }) => [code, message])).toEqual([
      ['rule-raised-to-minimum', 'net class "Signal": clearance 150 µm is raised to 180 µm'],
      ['rule-raised-to-minimum', 'net class "Power": clearance 150 µm is raised to 180 µm'],
      ['rule-raised-to-minimum', 'net class "structure-default": clearance 150 µm is raised to 180 µm'],
    ]);
  });

  it('raises the DSN rules to the minimums, and keeps what is above them', () => {
    const { board: on, diagnostics } = applyRuleOverrides(board, { minimums: { width: 300, clearance: 250 } });
    expect(classesOf(on)).toEqual([
      ['Signal', 3000, 2500, V600],
      ['Power', 5000, 3000, 'Plain'],
      ['structure-default', 3000, 2500, V600],
    ]);
    expect(on.defaults).toEqual({ width: 3000, clearance: 2500, smdSmdClearance: 500 });
    expect(diagnostics.map(({ message }) => message)).toEqual([
      'net class "Signal": width 250 µm is raised to 300 µm',
      'net class "Signal": clearance 200 µm is raised to 250 µm',
      'net class "structure-default": width 200 µm is raised to 300 µm',
      'net class "structure-default": clearance 200 µm is raised to 250 µm',
    ]);
  });

  it('applies the same rules through resolveRules', () => {
    const { board: on } = applyRuleOverrides(board, { allNetClasses: { width: 300, clearance: 150 } });
    const rules = resolveRules(on);
    expect([rules.wireWidth(0), rules.required({ kind: 'wire', net: 1 }, { kind: 'pad', net: null, smd: false })]).toEqual([3000, 1500]);
    expect(rules.required({ kind: 'pad', net: 0, smd: true }, { kind: 'pad', net: 1, smd: true })).toBe(500);
  });

  it('reuses a via of the board by its generated name, so no input via moves', () => {
    const { board: on, diagnostics } = applyRuleOverrides(board, { allNetClasses: { via: { diameter: 600, drill: 300 } } });
    expect(classesOf(on).map(([name, , , via]) => [name, via])).toEqual([
      ['Signal', V600],
      ['Power', V600],
      ['structure-default', V600],
    ]);
    expect([on.vias, on.wiring, diagnostics]).toEqual([board.vias, board.wiring, []]);
  });

  it('appends a via that the board does not have, once', () => {
    const { board: on } = applyRuleOverrides(board, { netClasses: { Signal: { via: { diameter: 450.5, drill: 200 } }, Power: { via: { diameter: 450.5, drill: 200 } } } });
    expect(on.vias).toEqual([...board.vias, { name: 'Via[0-1]_450.5:200_um', diameter: 4505, layers: [0, 1] }]);
    expect(on.classes.map(({ via, vias }) => [via, vias])).toEqual([[2, [2]], [2, [2]], [0, [0]]]);
  });

  it('floors a via whose drill it knows, and keeps one whose drill it does not with a warning', () => {
    const { board: on, diagnostics } = applyRuleOverrides(board, { minimums: { viaDiameter: 800 } });
    expect(classesOf(on).map(([name, , , via]) => [name, via])).toEqual([
      ['Signal', 'Via[0-1]_800:300_um'],
      ['Power', 'Plain'],
      ['structure-default', 'Via[0-1]_800:300_um'],
    ]);
    expect(on.vias).toEqual([...board.vias, { name: 'Via[0-1]_800:300_um', diameter: 8000, layers: [0, 1] }]);
    expect(on.wiring).toBe(board.wiring);
    expect(diagnostics.map(({ code }) => code)).toEqual(['rule-raised-to-minimum', 'rule-via-drill-unknown', 'rule-raised-to-minimum']);
  });

  it('floors a given via, and keeps an unchanged DSN via under a minimum it meets', () => {
    const { board: on } = applyRuleOverrides(board, { netClasses: { Power: { via: { diameter: 700, drill: 350 } } }, minimums: { viaDrill: 300 } });
    expect(classesOf(on).map(([, , , via]) => via)).toEqual([V600, 'Via[0-1]_700:350_um', V600]);
    expect(codesOf({ netClasses: { Power: { via: { diameter: 700, drill: 250 } } }, minimums: { viaDrill: 300 } })).toEqual(['rule-raised-to-minimum']);
  });

  it.each<[string, RuleOptions]>([
    ['a drill raised to the diameter', { minimums: { viaDrill: 700 } }],
    ['a drill raised above a given diameter', { allNetClasses: { via: { diameter: 600, drill: 300 } }, minimums: { viaDrill: 650 } }],
    ['a given drill at its diameter', { allNetClasses: { via: { diameter: 600, drill: 600 } } }],
    ['a given drill above its diameter', { netClasses: { Nope: { via: { diameter: 600, drill: 700 } } } }],
    ['a zero width', { allNetClasses: { width: 0 } }],
    ['a negative clearance', { netClasses: { Power: { clearance: -1 } } }],
    ['a width that rounds to nothing', { minimums: { width: 0.04 } }],
    ['an infinite diameter', { allNetClasses: { via: { diameter: Infinity, drill: 300 } } }],
    ['a drill that is not a number', { minimums: { viaDrill: Number.NaN } }],
  ])('throws RangeError for %s', (_, options) => {
    expect(() => applyRuleOverrides(board, options)).toThrow(RangeError);
  });

  it('throws RangeError for a generated name that the board has for another diameter', () => {
    const taken = boardWith('Via[0-1]_800:300_um', padstack('Via[0-1]_800:300_um', 750));
    expect(() => applyRuleOverrides(taken, { minimums: { viaDiameter: 800 } })).toThrow(RangeError);
  });

  it('warns about a class that the board does not have, also one named like a property of every object', () => {
    expect(codesOf({ netClasses: { Nope: { width: 300 }, toString: { width: 300 }, Signal: { width: 300 } } })).toEqual(['rule-class-unknown', 'rule-class-unknown']);
  });

  it('warns about a minimum neck width below the minimum width, which resolveRules raises', () => {
    const options = { minNeckWidth: 100, minimums: { width: 150 } };
    expect(codesOf(options)).toEqual(['rule-raised-to-minimum']);
    expect(codesOf({ minNeckWidth: 150, minimums: { width: 150 } })).toEqual([]);
    expect(resolveRules(applyRuleOverrides(board, options).board, options).minNeckWidth(0)).toBe(1500);
  });
});

describe('mergeRuleOptions', () => {
  const a: RuleOptions = {
    edgeClearance: 0,
    minNeckWidth: 100,
    allNetClasses: { width: 200, via: { diameter: 600, drill: 300 } },
    netClasses: { A: { width: 1, clearance: 2 } },
    minimums: { width: 100, viaDrill: 200 },
  };
  const b: RuleOptions = {
    edgeClearance: 500,
    holeClearance: 250,
    allNetClasses: { clearance: 150, via: { diameter: 800, drill: 400 } },
    netClasses: { A: { clearance: 3 }, B: { width: 4 } },
    minimums: { viaDrill: 250 },
  };
  const c: RuleOptions = { minNeckWidth: 120, netClasses: { B: { via: { diameter: 900, drill: 450 } } }, minimums: { clearance: 10 } };

  it('is the options themselves for one layer, and empty for none', () => {
    expect(mergeRuleOptions()).toEqual({});
    expect(mergeRuleOptions(undefined)).toEqual({});
    for (const options of [a, b, c, {}, { allNetClasses: {}, netClasses: {}, minimums: {} }]) {
      expect(mergeRuleOptions(options)).toStrictEqual(options);
      expect(mergeRuleOptions(undefined, options, undefined)).toStrictEqual(options);
    }
  });

  it('replaces scalars and via pairs, and merges the rest field by field', () => {
    expect(mergeRuleOptions(a, b)).toStrictEqual({
      edgeClearance: 500,
      holeClearance: 250,
      minNeckWidth: 100,
      allNetClasses: { width: 200, clearance: 150, via: { diameter: 800, drill: 400 } },
      netClasses: { A: { width: 1, clearance: 3 }, B: { width: 4 } },
      minimums: { width: 100, viaDrill: 250 },
    });
  });

  it('replaces each list of advanced rules, and whether vias may stack, as a whole', () => {
    const pair = { positive: 'P', negative: 'N', gapUm: 200 };
    const earlier: RuleOptions = {
      creepageRules: [{ netsA: ['HV'], netsB: ['LV'], clearanceUm: 3000 }],
      diffPairs: [pair],
      lengthRules: [{ net: 'A', minUm: 1000 }],
      allowStackedVias: false,
    };
    const later: RuleOptions = { lengthRules: [{ net: 'B', maxUm: 2000 }], matchGroups: [{ name: 'bus', nets: ['A', 'B'], toleranceUm: 50 }], allowStackedVias: true };
    expect(mergeRuleOptions(earlier, { edgeClearance: 500 }, later)).toStrictEqual({
      edgeClearance: 500,
      creepageRules: [{ netsA: ['HV'], netsB: ['LV'], clearanceUm: 3000 }],
      diffPairs: [pair],
      lengthRules: [{ net: 'B', maxUm: 2000 }],
      matchGroups: [{ name: 'bus', nets: ['A', 'B'], toleranceUm: 50 }],
      allowStackedVias: true,
    });
  });

  it('is associative', () => {
    for (const [x, y, z] of [[a, b, c], [c, b, a], [b, a, c], [a, a, b]] as const) {
      const all = mergeRuleOptions(x, y, z);
      expect(mergeRuleOptions(mergeRuleOptions(x, y), z)).toStrictEqual(all);
      expect(mergeRuleOptions(x, mergeRuleOptions(y, z))).toStrictEqual(all);
    }
  });

  it('changes none of its arguments', () => {
    const copy = structuredClone(a);
    mergeRuleOptions(a, b, c);
    expect(a).toStrictEqual(copy);
  });

  it('keeps a class named like a property of every object as a class', () => {
    // An object literal would take `__proto__` as its prototype, JSON and `fromEntries` as a field.
    const proto = { netClasses: Object.fromEntries([['__proto__', { width: 2 }]]) };
    const merged = mergeRuleOptions({ netClasses: { constructor: { width: 1 } } }, proto).netClasses ?? {};
    expect(Object.entries(merged)).toStrictEqual([['constructor', { width: 1 }], ['__proto__', { width: 2 }]]);
  });
});
