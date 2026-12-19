import { describe, expect, it } from 'vitest';
import { verifyDsn } from '../../../src/api.js';
import { autoroute } from '../../../src/autoroute.js';
import { KICAD_DEFAULT_RULES, kicadPcbToDsn } from '../../../src/kicad/export.js';
import { applySesToKicadPcb } from '../../../src/kicad/import.js';
import { parseKicadPcb } from '../../../src/kicad/parse.js';
import type { RuleOptions } from '../../../src/model/rules.js';
import { board, type Dialect } from './helpers.js';

/** Routes the board, splices the SES into it and verifies the result as exported again. */
async function roundTrip(dialect: Dialect, options: RuleOptions) {
  const pcb = board(dialect);
  const dsn = kicadPcbToDsn(pcb);
  const routed = await autoroute(dsn, options);
  const out = applySesToKicadPcb(pcb, routed.ses, options);
  return { pcb, ses: routed.ses, before: verifyDsn(dsn, options), out, after: verifyDsn(kicadPcbToDsn(out), options) };
}

describe('applySesToKicadPcb: a board routed by autoroute', () => {
  for (const dialect of ['codes', 'names'] as const) {
    it(`re-exports with 0 unrouted and keeps every byte of the input (${dialect})`, async () => {
      const { pcb, ses, before, out, after } = await roundTrip(dialect, KICAD_DEFAULT_RULES);
      expect(before.unrouted).toBe(3);
      expect(after.unrouted).toBe(0);
      expect(after.preExisting).toEqual([]);
      const k = parseKicadPcb(pcb).pcb?.rootEnd ?? -1;
      expect(out.slice(0, k)).toBe(pcb.slice(0, k));
      expect(out.endsWith(pcb.slice(k))).toBe(true);
      // Net A goes from F.Cu to B.Cu, so the router adds a via.
      expect(parseKicadPcb(out).pcb?.vias.length).toBeGreaterThan(1);
      expect(() => applySesToKicadPcb(out, ses, KICAD_DEFAULT_RULES)).toThrow(/protected items of the SES are not the tracks of the board/);
    });
  }

  it('writes the vias of an 0.8/0.4 class override with that size and drill', async () => {
    const { out, after } = await roundTrip('names', { ...KICAD_DEFAULT_RULES, allNetClasses: { via: { diameter: 800, drill: 400 } } });
    expect(after.unrouted).toBe(0);
    const added = (parseKicadPcb(out).pcb?.vias ?? []).slice(1);
    expect(added.length).toBeGreaterThan(0);
    for (const via of added) expect([via.size, via.drill, via.layers]).toEqual(['0.8', '0.4', ['F.Cu', 'B.Cu']]);
  });
});
