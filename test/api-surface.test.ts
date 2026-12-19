// The frozen public surface. A change here is a change of the API: the runtime names are checked by `pnpm test`, the
// shapes by `pnpm typecheck`.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as root from '../src/index.js';
import * as kicad from '../src/kicad/index.js';
import type { DruOutcome } from '../src/kicad/index.js';
import type {
  AutorouteOptions,
  AutorouteResult,
  AutorouterClient,
  Diagnostic,
  DsnDocument,
  NetClassRule,
  Request,
  Response,
  RouteProgress,
  RuleOptions,
  SerializableOptions,
  VerifyReport,
  Violation,
} from '../src/index.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runtime exports', () => {
  it('"." exports exactly the frozen names', () => {
    expect(Object.keys(root).sort()).toEqual([
      'BusyError',
      'DsnParseError',
      'UnsupportedBoardError',
      'VERSION',
      'autoroute',
      'createWorkerClient',
      'parseDsn',
      'verifyDsn',
      'verifySes',
    ]);
  });

  it('"./worker" is the worker entry, which exports nothing', async () => {
    vi.stubGlobal('addEventListener', () => undefined);
    vi.stubGlobal('postMessage', () => undefined);
    expect(Object.keys(await import('../src/worker/entry.js'))).toEqual([]);
  });

  it('"./kicad" exports exactly these names', () => {
    expect(Object.keys(kicad).sort()).toEqual([
      'KICAD_DEFAULT_RULES',
      'KicadPcbError',
      'applySesToKicadPcb',
      'convertKicadPcb',
      'kicadDruToRuleOptions',
      'kicadPcbToDsn',
      'mergeRuleOptions',
    ]);
  });

  it('the package exports these three entry points, built from the modules above', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { exports: object };
    expect(manifest.exports).toEqual({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './worker': { types: './dist/worker/entry.d.ts', import: './dist/worker/entry.js' },
      './kicad': { types: './dist/kicad/index.d.ts', import: './dist/kicad/index.js' },
    });
  });
});

// The shapes of ARCHITECTURE §3.6, written out apart from the source.
interface SpecRuleOptions {
  edgeClearance?: number;
  holeClearance?: number;
  minNeckWidth?: number;
}
// The net-class overrides of M7, all optional, so that a Phase 1 caller is unaffected.
interface SpecNetClassRule {
  width?: number;
  clearance?: number;
  via?: { diameter: number; drill: number };
}
interface SpecM7RuleOptions extends SpecRuleOptions {
  allNetClasses?: SpecNetClassRule;
  netClasses?: Readonly<Record<string, SpecNetClassRule>>;
  minimums?: { width?: number; clearance?: number; viaDiameter?: number; viaDrill?: number };
}
interface SpecAutorouteOptions extends SpecRuleOptions {
  seed?: number;
  maxPasses?: number;
  effortLimit?: number;
  timeLimitMs?: number;
  maxLatticeNodes?: number;
  // Of M7: the preferred axis of a layer, by name.
  layerDirections?: Readonly<Record<string, 'horizontal' | 'vertical'>>;
  signal?: AbortSignal;
  onProgress?: (p: RouteProgress) => void;
}
interface SpecVerifyReport {
  unrouted: number;
  routerIntroduced: readonly Violation[];
  preExisting: readonly Violation[];
}
interface SpecAutorouteResult {
  ses: string;
  status: 'complete' | 'partial';
  stoppedBy: 'converged' | 'passes' | 'effort' | 'time';
  report: SpecVerifyReport;
  diagnostics: Diagnostic[];
  stats: { passes: number; expansions: number; pitchNm: number };
}
type SpecSerializableOptions = Omit<SpecAutorouteOptions, 'signal' | 'onProgress'>;
type SpecRequest =
  | { v: 1; type: 'route'; id: string; dsn: string; options?: SpecSerializableOptions }
  | { v: 1; type: 'cancel'; id: string };
type SpecResponse =
  | { v: 1; type: 'progress'; id: string; progress: RouteProgress }
  | { v: 1; type: 'result'; id: string; result: AutorouteResult }
  | { v: 1; type: 'error'; id: string; error: { name: string; message: string; diagnostics?: Diagnostic[] } };

describe('types of ARCHITECTURE §3.6', () => {
  it('the option shapes are assignable to the exported types, and the other way round', () => {
    expectTypeOf<SpecRuleOptions>().toExtend<RuleOptions>();
    expectTypeOf<RuleOptions>().toExtend<SpecRuleOptions>();
    expectTypeOf<SpecAutorouteOptions>().toExtend<AutorouteOptions>();
    expectTypeOf<AutorouteOptions>().toExtend<SpecAutorouteOptions>();
    expectTypeOf<SpecSerializableOptions>().toExtend<SerializableOptions>();
    expectTypeOf<SerializableOptions>().toExtend<SpecSerializableOptions>();
  });

  it('the rule options are the Phase 1 options plus the overrides of M7', () => {
    expectTypeOf<SpecM7RuleOptions>().toEqualTypeOf<RuleOptions>();
    expectTypeOf<SpecNetClassRule>().toEqualTypeOf<NetClassRule>();
  });

  it('the exported result is assignable to the result shape', () => {
    expectTypeOf<AutorouteResult>().toExtend<SpecAutorouteResult>();
    expectTypeOf<VerifyReport>().toExtend<SpecVerifyReport>();
  });

  it('the functions have the signatures of §3.6', () => {
    expectTypeOf(root.autoroute).toEqualTypeOf<(dsn: string, options?: AutorouteOptions) => Promise<AutorouteResult>>();
    expectTypeOf(root.verifySes).toEqualTypeOf<(dsn: string, ses: string, options?: RuleOptions) => VerifyReport>();
    expectTypeOf(root.verifyDsn).toEqualTypeOf<(dsn: string, options?: RuleOptions) => VerifyReport>();
    expectTypeOf(root.parseDsn).parameters.toEqualTypeOf<[text: string]>();
    expectTypeOf(root.parseDsn).returns.toExtend<{ document?: DsnDocument; diagnostics: readonly Diagnostic[] }>();
    expectTypeOf(root.createWorkerClient).toEqualTypeOf<(worker: Worker) => AutorouterClient>();
    expectTypeOf<AutorouterClient['route']>().toEqualTypeOf<(dsn: string, options?: AutorouteOptions) => Promise<AutorouteResult>>();
  });

  it('the worker protocol is version 1 of §3.6', () => {
    expectTypeOf<SpecRequest>().toExtend<Request>();
    expectTypeOf<Request>().toExtend<SpecRequest>();
    expectTypeOf<SpecResponse>().toExtend<Response>();
    expectTypeOf<Response>().toExtend<SpecResponse>();
  });

  it('the errors carry diagnostics', () => {
    expectTypeOf<InstanceType<typeof root.DsnParseError>>().toExtend<Error & { readonly diagnostics: readonly Diagnostic[] }>();
    expectTypeOf<InstanceType<typeof root.UnsupportedBoardError>>().toExtend<Error & { readonly diagnostics: readonly Diagnostic[] }>();
    expectTypeOf<InstanceType<typeof root.BusyError>>().toExtend<Error>();
    expectTypeOf(root.VERSION).toBeString();
  });
});

// The surface of M7: "./kicad", whose rule options are those of ".".
interface SpecDruOutcome {
  readonly rule: string;
  readonly constraint: string;
  readonly outcome: 'applied' | 'partial' | 'not-enforced' | 'input-only' | 'ignored';
  readonly approximated: boolean;
}

describe('types of "./kicad"', () => {
  it('the functions have the signatures of M7', () => {
    expectTypeOf(kicad.kicadPcbToDsn).toEqualTypeOf<(pcbText: string) => string>();
    expectTypeOf(kicad.convertKicadPcb).toEqualTypeOf<(pcbText: string) => { dsn?: string; diagnostics: Diagnostic[] }>();
    expectTypeOf(kicad.applySesToKicadPcb).toEqualTypeOf<(pcbText: string, sesText: string, options?: RuleOptions) => string>();
    expectTypeOf(kicad.kicadDruToRuleOptions).toEqualTypeOf<
      (druText: string) => { options?: RuleOptions; outcomes: DruOutcome[]; diagnostics: Diagnostic[] }
    >();
    expectTypeOf(kicad.mergeRuleOptions).toEqualTypeOf<(...layers: readonly (RuleOptions | undefined)[]) => RuleOptions>();
    expectTypeOf(kicad.KICAD_DEFAULT_RULES).toEqualTypeOf<RuleOptions>();
  });

  it('a DRU outcome has the shape of M7, and KicadPcbError carries diagnostics', () => {
    expectTypeOf<SpecDruOutcome>().toEqualTypeOf<DruOutcome>();
    expectTypeOf<InstanceType<typeof kicad.KicadPcbError>>().toExtend<Error & { readonly diagnostics: readonly Diagnostic[] }>();
  });

  it('KiCad\'s default rules are the edge and hole clearances of a board without a project', () => {
    expect(kicad.KICAD_DEFAULT_RULES).toEqual({ edgeClearance: 500, holeClearance: 250 });
  });
});
