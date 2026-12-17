import { describe, expect, it } from 'vitest';
import { loadBoard } from '../../src/model/load.js';
import { planeContains, viaPlaneLayers } from '../../src/router/planes.js';
import { buildStaticMaps } from '../../src/router/static-maps.js';
import { contextOf, netNamed } from '../fixtures/router/search/boards.js';
import { readFixture } from '../helpers/fixtures.js';

const fixture = (name: string): string => readFixture(`router/planes/${name}.dsn`);
/** A point in µm. */
const at = (x: number, y: number): { x: number; y: number } => ({ x: x * 10, y: y * 10 });

describe('planeContains', () => {
  const { board } = loadBoard(fixture('three-layers'));
  const [gnd, a] = [netNamed(board, 'GND'), netNamed(board, 'A')];

  it.each([
    ['inside', at(5000, -2000), true],
    ['on an edge', at(4000, -2000), true],
    ['on a slanted edge', at(5000, -5000), true],
    ['beyond the slanted edge', at(5000, -5000.2), false],
    ['in a window', at(9000, -3000), false],
    ['on the edge of a window', at(8000, -3000), true],
    ['outside', at(3999.9, -2000), false],
  ])('%s', (_name, point, expected) => {
    expect(planeContains(board, gnd, 1, point)).toBe(expected);
  });

  it('is only true for the net and the layer of the plane', () => {
    expect([planeContains(board, a, 1, at(5000, -2000)), planeContains(board, gnd, 0, at(5000, -2000))]).toEqual([false, false]);
  });
});

describe('viaPlaneLayers', () => {
  it('has a power layer, which is not routable', () => {
    const { board } = loadBoard(fixture('one-layer'));
    const layersAt = (x: number, y: number): readonly number[] => viaPlaneLayers(board, netNamed(board, 'GND'), at(x, y), 3000);
    expect(board.layers.map(({ routable }) => routable)).toEqual([true, false]);
    expect(layersAt(3000, -4000)).toEqual([1]);
    // In the window, 300 µm from its edge and a little more.
    expect(layersAt(6300, -3500)).toEqual([1]);
    expect(layersAt(6300.1, -3500)).toEqual([]);
    expect(viaPlaneLayers(board, netNamed(board, 'A'), at(3000, -4000), 3000)).toEqual([]);
  });

  it('has each layer once and in order, also where planes of the net overlap', () => {
    const { board } = loadBoard(fixture('four-layers'));
    const layersAt = (net: string, x: number, y: number): readonly number[] => viaPlaneLayers(board, netNamed(board, net), at(x, y), 3000);
    expect(layersAt('GND', 6000, -6000)).toEqual([1]);
    expect(layersAt('GND', 11500, -1000)).toEqual([3]);
    expect(layersAt('GND', 8000, -3000)).toEqual([]);
    expect(layersAt('VCC', 8000, -3000)).toEqual([2]);
    const alsoOnTheBack = { ...board, planes: board.planes.map((plane) => (plane.layer === 2 ? { ...plane, net: netNamed(board, 'GND') } : plane)) };
    expect(viaPlaneLayers(alsoOnTheBack, netNamed(board, 'GND'), at(11500, -1000), 3000)).toEqual([2, 3]);
  });
});

describe.each([
  ['one-layer', [0]],
  ['three-layers', [0, 1, 2]],
  ['four-layers', [0, 1, 2, 3]],
])('the static maps of %s', (name, routable) => {
  const { board, rules, profiles, lattice, maps } = contextOf(fixture(name));

  it('are the same without the planes, so that no plane is in the way of another net', () => {
    const without = buildStaticMaps({ ...board, planes: [] }, rules, profiles, lattice);
    expect(board.planes.length).toBeGreaterThan(0);
    const different: string[] = [];
    for (let column = 0; column < lattice.nx * lattice.ny; column++) {
      for (const { id } of profiles.via) if (maps.viaOwner(id, column) !== without.viaOwner(id, column)) different.push(`via ${column}`);
      for (const { id } of profiles.wire) {
        lattice.layers.forEach((_, slot) => {
          if (maps.wireOwner(id, slot, column) !== without.wireOwner(id, slot, column)) different.push(`wire ${slot} ${column}`);
        });
      }
    }
    expect(different).toEqual([]);
  });

  it('are for the routable layers only', () => {
    expect(lattice.layers).toEqual(routable);
    expect(() => maps.wireOwner(0, routable.length, 0)).toThrow(RangeError);
  });
});
