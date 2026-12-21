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
  BoardMetrics,
  ConstraintIssue,
  ConstraintKind,
  CreepageRule,
  Diagnostic,
  DiffPairRule,
  DsnDocument,
  LengthRule,
  MatchGroupRule,
  NetClassRule,
  Request,
  Response,
  RoutePhaseTimings,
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
      'kicadProToRuleOptions',
      'mergeRuleOptions',
      'parseKicadPro',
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
// The advanced rules of M8 (0.1.0), all optional, so that a caller of 0.0.1 is unaffected.
interface SpecCreepageRule {
  readonly netsA: readonly string[];
  readonly netsB: readonly string[];
  readonly clearanceUm: number;
  readonly outerLayersOnly?: boolean;
}
interface SpecDiffPairRule {
  readonly name?: string;
  readonly positive: string;
  readonly negative: string;
  readonly gapUm: number;
  readonly widthUm?: number;
  readonly maxUncoupledLengthUm?: number;
  readonly maxSkewUm?: number;
}
interface SpecLengthRule {
  readonly net: string;
  readonly minUm?: number;
  readonly maxUm?: number;
  readonly fromPin?: { readonly ref: string; readonly pin: string };
  readonly toPin?: { readonly ref: string; readonly pin: string };
}
interface SpecMatchGroupRule {
  readonly name: string;
  readonly nets: readonly string[];
  readonly toleranceUm: number;
  readonly targetUm?: number;
}
interface SpecM8RuleOptions extends SpecM7RuleOptions {
  creepageRules?: readonly SpecCreepageRule[];
  diffPairs?: readonly SpecDiffPairRule[];
  lengthRules?: readonly SpecLengthRule[];
  matchGroups?: readonly SpecMatchGroupRule[];
  allowStackedVias?: boolean;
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
type SpecConstraintKind = 'length-min' | 'length-max' | 'length-match' | 'diff-pair-skew' | 'diff-pair-uncoupled';
interface SpecConstraintIssue {
  readonly kind: SpecConstraintKind;
  readonly nets: readonly number[];
  readonly actualUm: number;
  readonly targetUm: number;
  readonly toleranceUm?: number;
  readonly group?: string;
}
// Of M8: the lengths and skews that miss their targets, which are not violations.
interface SpecM8VerifyReport extends SpecVerifyReport {
  readonly constraints: readonly SpecConstraintIssue[];
}
interface SpecAutorouteResult {
  ses: string;
  status: 'complete' | 'partial';
  stoppedBy: 'converged' | 'passes' | 'effort' | 'time';
  report: SpecVerifyReport;
  diagnostics: Diagnostic[];
  stats: { passes: number; expansions: number; pitchNm: number };
  timings?: SpecRoutePhaseTimings;
  board?: SpecBoardMetrics;
}
// Of T31a: observational, so not part of the determinism of the result.
interface SpecRoutePhaseTimings {
  readonly parse: number;
  readonly lattice: number;
  readonly padAccess: number;
  readonly negotiate: number;
  readonly cleanup: number;
  readonly verify: number;
  readonly total: number;
}
interface SpecBoardMetrics {
  readonly nets: number;
  readonly routableNets: number;
  readonly layers: number;
  readonly routableLayers: number;
  readonly widthUm: number;
  readonly heightUm: number;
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

  it('the rule options are the Phase 1 options plus the overrides of M7 and the advanced rules of M8', () => {
    expectTypeOf<SpecM8RuleOptions>().toEqualTypeOf<RuleOptions>();
    expectTypeOf<SpecM7RuleOptions>().toExtend<RuleOptions>();
    expectTypeOf<SpecNetClassRule>().toEqualTypeOf<NetClassRule>();
    expectTypeOf<SpecCreepageRule>().toEqualTypeOf<CreepageRule>();
    expectTypeOf<SpecDiffPairRule>().toEqualTypeOf<DiffPairRule>();
    expectTypeOf<SpecLengthRule>().toEqualTypeOf<LengthRule>();
    expectTypeOf<SpecMatchGroupRule>().toEqualTypeOf<MatchGroupRule>();
  });

  it('the exported result is assignable to the result shape, which M8 extends with constraints', () => {
    expectTypeOf<AutorouteResult>().toExtend<SpecAutorouteResult>();
    expectTypeOf<AutorouteResult['timings']>().toEqualTypeOf<SpecRoutePhaseTimings | undefined>();
    expectTypeOf<AutorouteResult['board']>().toEqualTypeOf<SpecBoardMetrics | undefined>();
    expectTypeOf<SpecRoutePhaseTimings>().toEqualTypeOf<RoutePhaseTimings>();
    expectTypeOf<SpecBoardMetrics>().toEqualTypeOf<BoardMetrics>();
    expectTypeOf<VerifyReport>().toExtend<SpecVerifyReport>();
    expectTypeOf<VerifyReport>().toExtend<SpecM8VerifyReport>();
    expectTypeOf<SpecConstraintIssue>().toEqualTypeOf<ConstraintIssue>();
    expectTypeOf<SpecConstraintKind>().toEqualTypeOf<ConstraintKind>();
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
  it('the functions accept optional project text and expose the project diagnostics', () => {
    expectTypeOf<kicad.KicadConvertOptions>().toEqualTypeOf<{ readonly project?: string }>();
    expectTypeOf(kicad.parseKicadPro).toEqualTypeOf<(text: string) => { project?: kicad.KicadPro; diagnostics: Diagnostic[] }>();
    expectTypeOf(kicad.kicadProToRuleOptions).toEqualTypeOf<(text: string) => { options?: RuleOptions; diagnostics: Diagnostic[] }>();
    expectTypeOf(kicad.kicadPcbToDsn).toEqualTypeOf<(pcbText: string, options?: kicad.KicadConvertOptions) => string>();
    expectTypeOf(kicad.convertKicadPcb).toEqualTypeOf<(pcbText: string, options?: kicad.KicadConvertOptions) => { dsn?: string; diagnostics: Diagnostic[] }>();
    expectTypeOf(kicad.applySesToKicadPcb).toEqualTypeOf<(pcbText: string, sesText: string, options?: RuleOptions, kicadOptions?: kicad.KicadConvertOptions) => string>();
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
