import { describe, expect, it } from 'vitest';
import type { Board } from '../../src/model/board.js';
import { resolveRules } from '../../src/model/rules.js';
import { type Profiles, buildProfiles } from '../../src/router/profiles.js';
import { buildClean, dsn } from '../model/build/dsn.js';

/** A board with the given `(class …)` lines. The nets A to D have two pads each, and the net Single has one. */
function board(classes: string): Board {
  const pins = ['A', 'B', 'C', 'D'].flatMap((net, row) => [`(pin P ${net}1 0 ${row * 2000})`, `(pin P ${net}2 9000 ${row * 2000})`]);
  const nets = ['A', 'B', 'C', 'D'].map((net) => `(net ${net} (pins J1-${net}1 J1-${net}2))`);
  return buildClean(
    dsn({
      vias: '(via V Twin Large)',
      rule: '(rule (width 250) (clearance 150))',
      placement: '(component I (place J1 0 0 front 0))',
      library: `(image I ${pins.join(' ')} (pin P S 0 9000))
        (padstack P (shape (circle F 1000)))
        (padstack Twin (shape (circle F 600)) (shape (circle B 600)))
        (padstack Large (shape (circle F 800)) (shape (circle B 800)))`,
      network: `${nets.join(' ')} (net Single (pins J1-S)) ${classes}`,
    }),
  );
}

const profilesOf = (input: Board): Profiles => buildProfiles(input, resolveRules(input));
const rule = (via: string, width: number, clearance: number): string => `(circuit (use_via ${via})) (rule (width ${width}) (clearance ${clearance}))`;

describe('buildProfiles', () => {
  it('shares one wire profile between classes with different vias, and gives each via its own profile', () => {
    const profiles = profilesOf(board(`(class One A B ${rule('V', 200, 200)}) (class Two C ${rule('Large', 200, 200)}) (class Three D ${rule('V', 300, 250)})`));
    expect(profiles.wire).toEqual([
      { id: 0, width: 2000, clearance: 2000 },
      { id: 1, width: 3000, clearance: 2500 },
    ]);
    const span = { layers: [0, 1], fromLayer: 0, toLayer: 1 };
    expect(profiles.via).toEqual([
      { id: 0, diameter: 6000, clearance: 2000, via: 0, ...span },
      { id: 1, diameter: 8000, clearance: 2000, via: 2, ...span },
      { id: 2, diameter: 6000, clearance: 2500, via: 0, ...span },
    ]);
    expect([0, 1, 2, 3].map(profiles.wireOf)).toEqual([0, 0, 0, 1]);
    expect([0, 1, 2, 3].map(profiles.viaOf)).toEqual([0, 0, 1, 2]);
    expect([0, 1, 2, 3].map(profiles.viasOf)).toEqual([[0], [0], [1], [2]]);
    expect(profiles.finest).toBe(4000);
  });

  it('keeps padstacks of one diameter apart, because a class may only use its own', () => {
    const profiles = profilesOf(board(`(class One A B ${rule('V', 200, 200)}) (class Two C D ${rule('Twin', 200, 200)})`));
    expect(profiles.wire).toHaveLength(1);
    expect(profiles.via.map(({ diameter, via }) => [diameter, via])).toEqual([[6000, 0], [6000, 1]]);
  });

  it('gives a net a via profile for each via of its class, in the order of the class, the first being the primary one', () => {
    const profiles = profilesOf(board(`(class One A B (circuit (use_via Large V)) (rule (width 200) (clearance 200))) (class Two C D ${rule('V', 200, 200)})`));
    expect(profiles.via.map(({ id, via }) => [id, via])).toEqual([[0, 2], [1, 0]]);
    expect([0, 1, 2, 3].map(profiles.viasOf)).toEqual([[0, 1], [0, 1], [1], [1]]);
    expect([0, 1, 2, 3].map(profiles.viaOf)).toEqual([0, 0, 1, 1]);
  });

  it('ignores a class without a net of two pads, also for the finest class', () => {
    const profiles = profilesOf(board(`(class One A B C D ${rule('V', 200, 200)}) (class Fine Single ${rule('V', 100, 100)})`));
    expect(profiles.wire).toEqual([{ id: 0, width: 2000, clearance: 2000 }]);
    expect(profiles.wireOf(4)).toBe(-1);
    expect(profiles.viaOf(4)).toBe(-1);
    expect(profiles.viasOf(4)).toEqual([]);
    expect(profiles.finest).toBe(4000);
  });

  it('takes the smallest width + clearance, not the smallest width', () => {
    expect(profilesOf(board(`(class One A B ${rule('V', 150, 300)}) (class Two C D ${rule('V', 200, 200)})`)).finest).toBe(4000);
  });

  it('has no profile on a board without nets, where the structure defaults are the finest', () => {
    const profiles = profilesOf(buildClean(dsn({ rule: '(rule (width 250) (clearance 150))' })));
    expect(profiles).toMatchObject({ wire: [], via: [], finest: 4000 });
  });
});
