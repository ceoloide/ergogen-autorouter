import { describe, expect, it } from 'vitest';
import { viaDrill, viaPadstackName } from '../../src/model/via-name.js';

describe('viaPadstackName', () => {
  it.each([
    [2, 6000, 3000, 'Via[0-1]_600:300_um'],
    [2, 8000, 4000, 'Via[0-1]_800:400_um'],
    [4, 4505, 2001, 'Via[0-3]_450.5:200.1_um'],
    [1, 10, 1, 'Via[0-0]_1:0.1_um'],
  ])('%i layers, %i and %i units: %s', (layers, diameter, drill, name) => {
    expect(viaPadstackName(layers, diameter, drill)).toBe(name);
  });
});

describe('viaDrill', () => {
  it('reads back the drill of every generated name', () => {
    for (const [layers, diameter, drill] of [[2, 6000, 3000], [4, 4505, 2001], [2, 8001, 7999], [6, 1, 1], [2, 9_999_999, 9_999_998]] as const) {
      expect(viaDrill({ name: viaPadstackName(layers, diameter, drill), diameter })).toBe(drill);
    }
  });

  it.each([
    ['a name without sizes', { name: 'Via', diameter: 6000 }],
    ['a diameter that is not the padstack diameter', { name: 'Via[0-1]_600:300_um', diameter: 8000 }],
    ['sizes not at the end', { name: 'Via[0-1]_600:300_um_x', diameter: 6000 }],
    ['another unit', { name: 'Via[0-1]_0.6:0.3_mm', diameter: 6000 }],
    ['a size too long to be a length', { name: 'Via[0-1]_6000000000:300_um', diameter: 6000 }],
  ])('is null for %s', (_, via) => {
    expect(viaDrill(via)).toBeNull();
  });

  it('reads the sizes at the end of any name', () => {
    expect(viaDrill({ name: 'Custom_600:300_um', diameter: 6000 })).toBe(3000);
  });
});
