import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AutorouteOptions, autoroute, verifySes } from '../../src/index.js';
import { readFixture } from '../helpers/fixtures.js';
import { CompiledPackage } from './compile.js';

const CROSSING = readFixture('router/search/crossing.dsn');
const NARROW = readFixture('router/access/too-narrow.dsn');

let compiled: CompiledPackage;

beforeAll(() => {
  compiled = new CompiledPackage();
  compiled.write('crossing.dsn', CROSSING);
  compiled.write('narrow.dsn', NARROW);
  compiled.write('tree.dsn', readFixture('router/route/tree.dsn'));
  compiled.write('bad.dsn', '(pcb test');
  compiled.write('unsupported.dsn', readFixture('dsn/dialect.dsn'));
  compiled.write('rules.json', JSON.stringify({ edgeClearance: 700, allNetClasses: { width: 250, via: { diameter: 800, drill: 400 } } }));
  compiled.write('bad-rules.json', JSON.stringify({ minimums: { viaDrill: 0 } }));
});

afterAll(() => {
  compiled.remove();
});

describe('route', { timeout: 30_000 }, () => {
  it('writes a clean SES and exits with 0', () => {
    const { status, stdout, stderr } = compiled.run(['route', 'crossing.dsn', '-o', 'crossing.ses']);
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stdout).toMatch(/^complete, stopped by: converged\nunrouted connections: 0\nexpanded nodes: \d+\n$/);
    const { unrouted, routerIntroduced } = verifySes(CROSSING, compiled.read('crossing.ses'));
    expect({ unrouted, routerIntroduced }).toEqual({ unrouted: 0, routerIntroduced: [] });
  });

  it('writes what it has and exits with 1 when a connection is missing', () => {
    const { status, stdout } = compiled.run(['route', 'narrow.dsn', '-o', 'narrow.ses']);
    expect(status).toBe(1);
    expect(stdout).toContain('partial, stopped by: converged\nunrouted connections: 1\n');
    expect(verifySes(NARROW, compiled.read('narrow.ses')).unrouted).toBe(1);
  });

  it('prints the result without the SES with --json', async () => {
    const { status, stdout } = compiled.run(['route', 'narrow.dsn', '-o', 'json.ses', '--json']);
    expect(status).toBe(1);
    const { ses, timings, board, ...result } = await autoroute(NARROW);
    const { timings: printedTimings, board: printedBoard, ...printed } = JSON.parse(stdout);
    expect(printed).toEqual(result);
    expect(printedBoard).toEqual(board);
    expect(Object.keys(printedTimings)).toEqual(Object.keys(timings ?? {}));
    expect(compiled.read('json.ses')).toBe(ses);
  });

  it('prints the timings and the metrics of the board with --json', () => {
    const { status, stdout } = compiled.run(['route', 'crossing.dsn', '-o', 'metrics.ses', '--json']);
    expect(status).toBe(0);
    const { timings, board } = JSON.parse(stdout);
    expect(Object.keys(timings).sort()).toEqual(['cleanup', 'lattice', 'negotiate', 'padAccess', 'parse', 'total', 'verify']);
    expect(Object.keys(board).sort()).toEqual(['heightUm', 'layers', 'nets', 'routableLayers', 'routableNets', 'widthUm']);
    for (const value of Object.values<number>(timings)) expect(value).toBeGreaterThanOrEqual(0);
  });

  it.each([
    [['--max-passes', '0'], 'passes'],
    [['--effort-limit', '2000'], 'effort'],
    [['--time-limit-ms', '0'], 'time'],
  ])('stops at the limit of %s', (flags, stoppedBy) => {
    const { status, stdout } = compiled.run(['route', 'tree.dsn', '-o', 'limited.ses', ...flags]);
    expect(status).toBe(1);
    expect(stdout).toContain(`partial, stopped by: ${stoppedBy}\n`);
  });

  it.each([
    ['tree.dsn', ['--seed', '2'], { seed: 2 }],
    ['narrow.dsn', ['--min-neck-width', '99.6'], { minNeckWidth: 99.6 }],
    [
      'tree.dsn',
      ['--layer-direction', 'F.Cu=vertical', '--layer-direction', 'B.Cu=vertical', '--layer-direction', 'F.Cu=horizontal'],
      { layerDirections: { 'F.Cu': 'horizontal', 'B.Cu': 'vertical' } } satisfies AutorouteOptions,
    ],
    ['crossing.dsn', ['--edge-clearance', '700', '--hole-clearance', '300'], { edgeClearance: 700, holeClearance: 300 }],
    [
      'crossing.dsn',
      ['--rules', 'rules.json', '--edge-clearance', '600'],
      { edgeClearance: 600, allNetClasses: { width: 250, via: { diameter: 800, drill: 400 } } },
    ],
  ])('routes %s with %s', async (file, flags, options) => {
    compiled.run(['route', file, '--output', 'options.ses', ...flags]);
    expect(compiled.read('options.ses')).toBe((await autoroute(compiled.read(file), options)).ses);
  });

  it.each([
    ['no file', ['-o', 'x.ses'], 'UsageError'],
    ['two files', ['crossing.dsn', 'tree.dsn', '-o', 'x.ses'], 'UsageError'],
    ['no SES file', ['crossing.dsn'], 'UsageError'],
    ['an unknown flag', ['crossing.dsn', '-o', 'x.ses', '--fast'], 'UsageError'],
    ['a bad number', ['crossing.dsn', '-o', 'x.ses', '--max-passes', '1.5'], 'UsageError: --max-passes must be a whole number'],
    ['a bad length', ['crossing.dsn', '-o', 'x.ses', '--edge-clearance', '1mm'], 'UsageError'],
    ['a bad axis', ['crossing.dsn', '-o', 'x.ses', '--layer-direction', 'F.Cu=diagonal'], 'UsageError: --layer-direction must be'],
    ['a direction without a layer', ['crossing.dsn', '-o', 'x.ses', '--layer-direction', 'horizontal'], 'UsageError: --layer-direction must be'],
    ['a missing file', ['missing.dsn', '-o', 'x.ses'], 'ENOENT'],
    ['a missing rules file', ['crossing.dsn', '-o', 'x.ses', '--rules', 'missing.json'], 'ENOENT'],
    ['rules that cannot apply', ['crossing.dsn', '-o', 'x.ses', '--rules', 'bad-rules.json'], 'RangeError: minimums.viaDrill'],
    ['a DSN that does not parse', ['bad.dsn', '-o', 'x.ses'], 'DsnParseError'],
    ['an unsupported DSN', ['unsupported.dsn', '-o', 'x.ses'], 'UnsupportedBoardError'],
  ])('exits with 2 for %s, without an SES', (_case, args, message) => {
    const { status, stdout, stderr } = compiled.run(['route', ...args]);
    expect({ status, stdout }).toEqual({ status: 2, stdout: '' });
    expect(stderr).toContain(message);
    expect(() => compiled.read('x.ses')).toThrow('ENOENT');
  });
});
