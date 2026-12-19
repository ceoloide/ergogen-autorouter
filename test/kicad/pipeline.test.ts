// The KiCad path as a caller of the package takes it: everything but `autoroute` and the verifier from "./kicad".
import { describe, expect, it } from 'vitest';
import { autoroute, verifyDsn, verifySes } from '../../src/index.js';
import {
  KICAD_DEFAULT_RULES,
  KicadPcbError,
  applySesToKicadPcb,
  convertKicadPcb,
  kicadDruToRuleOptions,
  kicadPcbToDsn,
  mergeRuleOptions,
} from '../../src/kicad/index.js';
import { parseKicadPcb } from '../../src/kicad/parse.js';
import { board } from './import/helpers.js';

// A minimum via of 0.7 mm, and a clearance to unplated holes that the model can only partly check.
const DRU = `(version 1)
(rule "Via size" (constraint via_diameter (min 0.7mm)))
(rule "Hole to copper" (constraint hole_clearance (min 0.3mm)))
`;

describe('the KiCad pipeline of "./kicad"', () => {
  it('layers the rules: KiCad\'s defaults, then the .kicad_dru, then the caller\'s', () => {
    const lowered = kicadDruToRuleOptions(DRU);
    expect(lowered.outcomes.map(({ outcome }) => outcome)).toEqual(['applied', 'partial']);
    expect(lowered.diagnostics.map(({ code }) => code)).toEqual(['dru-not-enforced']);
    expect(mergeRuleOptions(KICAD_DEFAULT_RULES, lowered.options, { edgeClearance: 600 })).toEqual({
      edgeClearance: 600,
      holeClearance: 300,
      minimums: { viaDiameter: 700 },
    });
  });

  for (const dialect of ['codes', 'names'] as const) {
    it(`routes a board and splices the tracks into it in its own net dialect (${dialect})`, async () => {
      const pcb = board(dialect);
      const rules = mergeRuleOptions(KICAD_DEFAULT_RULES, kicadDruToRuleOptions(DRU).options);
      const converted = convertKicadPcb(pcb);
      expect(converted.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
      const dsn = kicadPcbToDsn(pcb);
      expect(converted.dsn).toBe(dsn);

      const routed = await autoroute(dsn, rules);
      expect(routed.status).toBe('complete');
      const verified = verifySes(dsn, routed.ses, rules);
      expect({ unrouted: verified.unrouted, routerIntroduced: verified.routerIntroduced }).toEqual({ unrouted: 0, routerIntroduced: [] });

      const out = applySesToKicadPcb(pcb, routed.ses, rules);
      const k = parseKicadPcb(pcb).pcb?.rootEnd ?? -1;
      expect(out.slice(0, k)).toBe(pcb.slice(0, k));
      expect(out.endsWith(pcb.slice(k))).toBe(true);
      const block = out.slice(k, out.length - (pcb.length - k));
      expect(block).toMatch(dialect === 'codes' ? /\(net \d+\)/ : /\(net "A"\)/);
      expect(block).not.toMatch(dialect === 'codes' ? /\(net "/ : /\(net \d/);
      // Net A goes from F.Cu to B.Cu, through a via of the .kicad_dru's minimum size.
      expect(block).toContain('(size 0.7) (drill 0.3)');

      const after = verifyDsn(kicadPcbToDsn(out), rules);
      expect(after.unrouted).toBe(0);
      expect(after.preExisting).toEqual(verifyDsn(dsn, rules).preExisting);
    });
  }

  it('reports a board it cannot export: convertKicadPcb with diagnostics, kicadPcbToDsn with KicadPcbError', () => {
    const converted = convertKicadPcb('(kicad_pcb (version 20260206)');
    expect(converted.dsn).toBeUndefined();
    expect(converted.diagnostics.some(({ severity }) => severity === 'error')).toBe(true);
    expect(() => kicadPcbToDsn('(kicad_pcb (version 20260206)')).toThrow(KicadPcbError);
  });
});
