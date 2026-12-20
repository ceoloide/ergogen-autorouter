import { describe, expect, it } from 'vitest';
import { DsnParseError, type NetConnectivity, type RuleOptions, UnsupportedBoardError, type VerifyReport, type Violation, verifyDsn } from '../../src/index.js';
import { readFixture } from '../helpers/fixtures.js';
import { dsn } from '../model/build/dsn.js';

const TWO_PADS = {
  placement: '(component Pads (place J1 0 0 front 0))',
  library: '(image Pads (pin Front 1 0 0) (pin Front 2 5000 0)) (padstack Front (shape (circle F 1000)))',
  network: '(net A (pins J1-1 J1-2))',
};

function thrownBy(text: string): unknown {
  try {
    return verifyDsn(text);
  } catch (error) {
    return error;
  }
}

describe('verifyDsn', () => {
  it('counts the wiring of the DSN as input', () => {
    const open: VerifyReport = verifyDsn(dsn(TWO_PADS));
    expect(open.unrouted).toBe(1);
    const closed = verifyDsn(dsn({ ...TWO_PADS, wiring: '(wire (path F 200 0 0 5000 0)(net A)(type protect))' }));
    const nets: NetConnectivity[] = [
      { net: 0, components: [{ pads: [0, 1], planes: [], inputWires: [0], inputVias: [], routedWires: [], routedVias: [] }], unrouted: 0 },
    ];
    const violations: Violation[] = [];
    expect(closed).toEqual({ unrouted: 0, nets, routerIntroduced: violations, preExisting: violations, constraints: [] });
  });

  it.each([
    ['pads', 2],
    ['wires', 3],
    ['planes', 5],
    ['nets', 3],
  ])('sums the unrouted connections of %s.dsn', (name, unrouted) => {
    expect(verifyDsn(readFixture(`verify/connectivity/${name}.dsn`)).unrouted).toBe(unrouted);
  });

  it('accepts rule options, which do not change the connectivity', () => {
    const options: RuleOptions = { edgeClearance: 500, holeClearance: 280, minNeckWidth: 100 };
    expect(verifyDsn(dsn(TWO_PADS), options).nets).toEqual(verifyDsn(dsn(TWO_PADS)).nets);
  });

  it('throws DsnParseError for a text that is not a DSN', () => {
    const error = thrownBy('(pcb broken');
    expect(error).toBeInstanceOf(DsnParseError);
    expect(error).toHaveProperty('diagnostics.0.severity', 'error');
  });

  it('throws UnsupportedBoardError for a board that cannot be modelled', () => {
    const error = thrownBy(dsn({ ...TWO_PADS, units: '(resolution mil 10) (unit mil)' }));
    expect(error).toBeInstanceOf(UnsupportedBoardError);
    expect(error).toHaveProperty('diagnostics.0.code', 'unsupported-unit');
  });
});
