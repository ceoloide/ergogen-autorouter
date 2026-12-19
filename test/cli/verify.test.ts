import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyDsn } from '../../src/index.js';
import { dsn } from '../model/build/dsn.js';
import { CompiledPackage } from './compile.js';

let compiled: CompiledPackage;

beforeAll(() => {
  compiled = new CompiledPackage();
  compiled.write('open.dsn', BOARD);
  compiled.write('bad.dsn', '(pcb test');
  compiled.write('unsupported.dsn', dsn({ units: '(resolution mm 10) (unit mm)' }));
  compiled.write('routed.ses', ses('(wire (path F 2000 0 0 100000 0))'));
  compiled.write('near-edge.ses', ses('(wire (path F 2000 0 0 0 47000 100000 47000 100000 0))'));
  compiled.write('necked.ses', ses('(wire (path F 1200 0 0 100000 0))'));
  compiled.write('empty.ses', ses(''));
  compiled.write('bad.ses', '(session');
  compiled.write('edge.json', JSON.stringify({ edgeClearance: 200.1 }));
  compiled.write('wide.json', JSON.stringify({ netClasses: { C: { width: 150 } }, minimums: { width: 125 } }));
  compiled.write('not-json.json', '{ edgeClearance: 1 }');
  compiled.write('typo.json', JSON.stringify({ minimum: { width: 125 } }));
  compiled.write('wrong-type.json', JSON.stringify({ allNetClasses: { via: { diameter: 800 } } }));
  compiled.write('zero.json', JSON.stringify({ allNetClasses: { width: 0 } }));
  compiled.write('negative.json', JSON.stringify({ edgeClearance: -1 }));
});

afterAll(() => {
  compiled.remove();
});

/** Two pads of one net, 10 mm apart, on a board whose edge is 5 mm from them, and a hole 0.5 mm off their line. */
const BOARD = dsn({
  structure: '(boundary (path pcb 0 -5000 -5000 15000 -5000 15000 5000 -5000 5000 -5000 -5000))',
  placement: '(component I (place A 0 0 front 0) (place B 10000 0 front 0)) (component H (place M 5000 0 front 0))',
  library: '(image I (pin P 1 0 0)) (image H (keepout "" (circle F 1000 0 900)) (keepout "" (circle B 1000 0 900))) (padstack P (shape (circle F 500)) (attach off))',
  network: '(net N (pins A-1 B-1)) (class C N (circuit (use_via V)) (rule (width 200) (clearance 200)))',
});

const ses = (wires: string): string =>
  `(session test (base_design test) (placement (resolution um 10)) (was_is) (routes (resolution um 10) (parser) (library_out) (network_out (net N ${wires}))))`;

describe('verify', { timeout: 30_000 }, () => {
  it('exits with 1 for a board with a missing connection', () => {
    const { status, stdout, stderr } = compiled.run(['verify', 'open.dsn']);
    expect({ status, stderr }).toEqual({ status: 1, stderr: '' });
    expect(stdout).toBe('unrouted connections: 1 on 1 nets\nrouter-introduced violations: 0\npre-existing violations: 0\n');
  });

  it('exits with 0 for a clean SES and with 1 for an SES that adds nothing', () => {
    expect(compiled.run(['verify', 'open.dsn', 'routed.ses'])).toMatchObject({ status: 0, stdout: expect.stringContaining('unrouted connections: 0\n') });
    expect(compiled.run(['verify', 'open.dsn', 'empty.ses']).status).toBe(1);
  });

  it.each([
    // The gap is 200 µm to the edge and 300 µm to the hole.
    ['--edge-clearance', 'near-edge.ses', '200', '200.1', 'edge'],
    ['--hole-clearance', 'routed.ses', '300', '300.1', 'hole'],
    ['--min-neck-width', 'necked.ses', '120', '120.1', 'width'],
  ])('applies %s', (flag, file, allowed, violated, kind) => {
    expect(compiled.run(['verify', 'open.dsn', file, flag, allowed])).toMatchObject({ status: 0 });
    const { status, stdout } = compiled.run(['verify', 'open.dsn', file, flag, violated]);
    expect(status).toBe(1);
    expect(stdout).toContain(`router-introduced violations: 1 (${kind} 1)`);
  });

  it('applies the rules of --rules, and the other rule flags over them', () => {
    expect(compiled.run(['verify', 'open.dsn', 'near-edge.ses', '--rules', 'edge.json'])).toMatchObject({ status: 1, stdout: expect.stringContaining('(edge 1)') });
    expect(compiled.run(['verify', 'open.dsn', 'near-edge.ses', '--rules', 'edge.json', '--edge-clearance', '200'])).toMatchObject({ status: 0 });
    // 200 µm wires in a class of 150 µm, and a 120 µm neck below the minimum of 125 µm.
    expect(compiled.run(['verify', 'open.dsn', 'routed.ses', '--rules', 'wide.json'])).toMatchObject({ status: 1, stdout: expect.stringContaining('(width 1)') });
    expect(compiled.run(['verify', 'open.dsn', 'necked.ses', '--rules', 'wide.json'])).toMatchObject({ status: 1, stdout: expect.stringContaining('(width 1)') });
  });

  it('writes the report with --json', () => {
    const { status, stdout } = compiled.run(['verify', '--json', 'open.dsn']);
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toEqual(verifyDsn(BOARD));
  });

  it.each([
    ['no command', [], 'UsageError'],
    ['an unknown command', ['check'], 'UsageError'],
    ['no file', ['verify'], 'UsageError'],
    ['three files', ['verify', 'open.dsn', 'routed.ses', 'routed.ses'], 'UsageError'],
    ['an unknown flag', ['verify', 'open.dsn', '--strict'], 'UsageError'],
    ['a bad length', ['verify', 'open.dsn', '--edge-clearance', '0.5mm'], 'UsageError'],
    ['a missing file', ['verify', 'missing.dsn'], 'ENOENT'],
    ['a rules file that is not JSON', ['verify', 'open.dsn', '--rules', 'not-json.json'], 'UsageError: --rules not-json.json is not JSON'],
    ['a rules file with an unknown field', ['verify', 'open.dsn', '--rules', 'typo.json'], 'UsageError: the rules file has no field "minimum"'],
    ['a via without a drill', ['verify', 'open.dsn', '--rules', 'wrong-type.json'], 'UsageError: allNetClasses.via needs a diameter and a drill'],
    ['a negative length in a rules file', ['verify', 'open.dsn', '--rules', 'negative.json'], 'UsageError: edgeClearance must be a length in µm, not -1'],
    ['rules that cannot apply', ['verify', 'open.dsn', '--rules', 'zero.json'], 'RangeError: allNetClasses.width'],
    ['a DSN that does not parse', ['verify', 'bad.dsn'], 'DsnParseError'],
    ['an unsupported DSN', ['verify', 'unsupported.dsn'], 'UnsupportedBoardError'],
    ['an SES that does not parse', ['verify', 'open.dsn', 'bad.ses'], 'DsnParseError'],
  ])('exits with 2 for %s', (_case, args, message) => {
    const { status, stdout, stderr } = compiled.run(args);
    expect({ status, stdout }).toEqual({ status: 2, stdout: '' });
    expect(stderr).toContain(message);
  });
});
