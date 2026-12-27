import type { Diagnostic } from './dsn/diagnostics.js';
import { UNIT_NM } from './geom/units.js';
import { type Board, EMPTY_WIRING, type LayerId } from './model/board.js';
import { loadBoard } from './model/load.js';
import { type BoardMetrics, boardMetrics } from './model/metrics.js';
import { withoutAdoption } from './model/normalise.js';
import { type RuleOptions, resolveRules } from './model/rules.js';
import { UNITS_PER_UM } from './model/unsupported.js';
import { startClock } from './router/clock.js';
import type { Axis } from './router/context.js';
import { DEFAULT_SEED } from './router/net-order.js';
import { type RouteProgress, createRouteSession } from './router/route.js';
import { parseSes } from './ses/parse.js';
import { writeSes } from './ses/write.js';
import { netConnectivity } from './verify/connectivity.js';
import type { ItemRef, VerifyReport, Violation } from './verify/report.js';
import { inputViolation } from './verify/structure.js';
import { verifyBoard } from './verify/verify.js';

export interface AutorouteOptions extends RuleOptions {
  /** Only decides the order in which to route nets that are alike. Default: 1. */
  seed?: number;
  /** How often to go over the nets at most, on all lattices together. Default: 200. */
  maxPasses?: number;
  /**
   * How many lattice nodes all searches on the whole board together may expand. A board whose finest lattice would
   * have more than `maxLatticeNodes` nodes may expand as many again to route connections that are still missing on
   * finer lattices over their regions. Default: 400 million.
   */
  effortLimit?: number;
  /** Checked every few milliseconds. The result then depends on the speed of the machine. Default: no limit. */
  timeLimitMs?: number;
  /** A larger board gets a coarser lattice. Default: 24 million. */
  maxLatticeNodes?: number;
  /**
   * The axis along which wires on a layer, by name, should preferably run. Only the cost of a path changes, not what
   * is legal. Default: none on any layer.
   */
  layerDirections?: Readonly<Record<string, 'horizontal' | 'vertical'>>;
  signal?: AbortSignal;
  onProgress?: (progress: RouteProgress) => void;
}

export type { BoardMetrics };

/** Where the wall-clock time of `autoroute` went, in milliseconds. Observational: the routing never reads it. */
export interface RoutePhaseTimings {
  /** Loading the board, the layer directions, the rules and the connectivity of the DSN. */
  readonly parse: number;
  /** Building the profiles, the lattices and the maps of the board, on all lattices and regions. */
  readonly lattice: number;
  /** Building the access of the pads, on all lattices and regions. */
  readonly padAccess: number;
  /** The rest of the routing: searching, negotiating and refining regions. */
  readonly negotiate: number;
  /** `cleanupWiring` and the lengthening of wires. */
  readonly cleanup: number;
  /** Checking the result, and writing and reading back the SES. */
  readonly verify: number;
  /** From the start of `autoroute` to its result. */
  readonly total: number;
}

export interface AutorouteResult {
  ses: string;
  /** `complete` iff `report.unrouted` is 0. */
  status: 'complete' | 'partial';
  /**
   * `converged` if no two nets were in each other's way at the end, or if their number did not go down for many passes.
   * Either way, more effort would hardly have added a connection, also if some are missing.
   */
  stoppedBy: 'converged' | 'passes' | 'effort' | 'time';
  /** What `verifySes` reports for `ses` with the same rules. */
  report: VerifyReport;
  diagnostics: Diagnostic[];
  stats: { passes: number; expansions: number; pitchNm: number };
  /**
   * Where the wall-clock time went. These are measurements, so they differ from run to run and from machine to machine,
   * also when `stoppedBy` is not `time`; they are the one part of the result that is not deterministic.
   */
  timings?: RoutePhaseTimings;
  /** A summary of the board. Deterministic, like `ses`. */
  board?: BoardMetrics;
}

const DEFAULT_MAX_PASSES = 200;
const DEFAULT_EFFORT_LIMIT = 400e6;
const DEFAULT_MAX_LATTICE_NODES = 24e6;

/**
 * Routes the board of a DSN and returns the routing as an SES. The wires and vias of the DSN stay as they are, whatever
 * their type, and new wires may start and end in them. Unless `stoppedBy` is `time`, `ses`, `status`, `stats`, `report`,
 * `diagnostics` and `board` depend only on the arguments; `timings` is wall-clock time and differs from run to run. It
 * has no violation that the router introduced: connections with one are removed, and are
 * then missing from the result. Lengths and skews that miss the targets of the rule options are only reported, in
 * `report.constraints` and as warnings: nothing is removed for them.
 *
 * Rejects with `DsnParseError`, `UnsupportedBoardError`, a `RangeError` if `maxLatticeNodes` is below the number of
 * routable layers, a rule option cannot apply or a layer direction is neither `horizontal` nor `vertical`, or a
 * `DOMException` named `AbortError` if `signal` is aborted.
 */
export async function autoroute(dsn: string, options: AutorouteOptions = {}): Promise<AutorouteResult> {
  const clock = startClock(options.signal);
  await clock.checkpoint();
  const loaded = loadBoard(dsn, options);
  const { board } = loaded;
  const { directions, diagnostics: unknownLayers } = directionsOf(board, options.layerDirections);
  const warnings = [...loaded.diagnostics, ...unknownLayers];
  const routable = withoutAdoption(board);
  const rules = resolveRules(routable, options);
  const connectivity = netConnectivity(routable, EMPTY_WIRING);
  const parseMs = clock.elapsedMs();
  const session = createRouteSession(
    routable,
    rules,
    connectivity,
    {
      seed: options.seed ?? DEFAULT_SEED,
      maxPasses: options.maxPasses ?? DEFAULT_MAX_PASSES,
      effortLimit: options.effortLimit ?? DEFAULT_EFFORT_LIMIT,
      timeLimitMs: options.timeLimitMs ?? null,
      maxLatticeNodes: options.maxLatticeNodes ?? DEFAULT_MAX_LATTICE_NODES,
    },
    { directions, connectivityOf: (derived) => netConnectivity(derived, EMPTY_WIRING) },
  );
  const { stoppedBy, passes, expansions } = await session.run(options);

  let verifyMs = 0;
  const verifying = <T>(work: () => T): T => {
    const begin = clock.elapsedMs();
    try {
      return work();
    } finally {
      verifyMs += clock.elapsedMs() - begin;
    }
  };

  // The router keeps every rule by construction. The check does not rely on that. It ends, because each round removes
  // a connection. Constraints are not violations, so they remove nothing.
  const illegal: Diagnostic[] = [];
  let wiring = session.wiring();
  let report = verifying(() => verifyBoard(board, wiring, options));
  while (report.routerIntroduced.length > 0) {
    illegal.push(...report.routerIntroduced.map((violation) => internalLegality(board, violation)));
    session.drop(report.routerIntroduced.flatMap(routerItems));
    await clock.checkpoint();
    wiring = session.wiring();
    report = verifying(() => verifyBoard(board, wiring, options));
  }

  const ses = verifying(() => {
    const written = writeSes(board, wiring);
    assertInputEchoed(board, written);
    return written;
  });
  const { lattice, padAccess, negotiate, cleanup } = session.timings;
  return {
    ses,
    status: report.unrouted === 0 ? 'complete' : 'partial',
    stoppedBy,
    report,
    diagnostics: [...warnings, ...session.diagnostics, ...illegal],
    stats: { passes, expansions, pitchNm: session.pitch * UNIT_NM },
    timings: { parse: parseMs, lattice, padAccess, negotiate, cleanup, verify: verifyMs, total: clock.elapsedMs() },
    board: boardMetrics(board),
  };
}

/**
 * The preferred axes by routable layer, and a `layer-unknown` warning for each name that is not one. Throws
 * `RangeError` for an axis that is neither `horizontal` nor `vertical`.
 */
function directionsOf(
  board: Board,
  layerDirections: AutorouteOptions['layerDirections'] = {},
): { directions: Map<LayerId, Axis>; diagnostics: Diagnostic[] } {
  const directions = new Map<LayerId, Axis>();
  const diagnostics: Diagnostic[] = [];
  for (const [name, axis] of Object.entries(layerDirections)) {
    if (axis !== 'horizontal' && axis !== 'vertical') throw new RangeError(`layerDirections["${name}"] is ${JSON.stringify(axis)}, not "horizontal" or "vertical"`);
    const layer = board.layers.find((candidate) => candidate.routable && candidate.name === name);
    if (layer !== undefined) directions.set(layer.id, axis);
    else diagnostics.push({ severity: 'warning', code: 'layer-unknown', message: `layerDirections names "${name}", which is not a routable layer of the board` });
  }
  return { directions, diagnostics };
}

/** The input wiring is fixed, so a result without all of it, unchanged, must not leave the router. */
function assertInputEchoed(board: Board, ses: string): void {
  const echoed = parseSes(ses, board).content?.echoed;
  if (echoed === undefined || inputViolation(board, echoed) !== undefined) throw new Error('the SES does not hold the wiring of the DSN unchanged');
}

type RouterItem = ItemRef & { readonly kind: 'wire' | 'via' };

const isRouterItem = (item: ItemRef | undefined): item is RouterItem => item?.origin === 'router' && (item.kind === 'wire' || item.kind === 'via');

const routerItems = ({ a, b }: Violation): RouterItem[] => [a, b].filter(isRouterItem);

function internalLegality(board: Board, violation: Violation): Diagnostic {
  const { kind, at } = violation;
  const nets = new Set(routerItems(violation).map(({ net }) => `"${board.nets[net ?? -1]?.name}"`));
  return {
    severity: 'warning',
    code: 'internal-legality',
    message: `${kind} violation at (${at.x / UNITS_PER_UM}, ${at.y / UNITS_PER_UM}) µm: the connections of net ${[...nets].join(' and ')} there are removed`,
  };
}
