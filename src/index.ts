export { verifyDsn, verifySes } from './api.js';
export { type AutorouteOptions, type AutorouteResult, type BoardMetrics, type RoutePhaseTimings, autoroute } from './autoroute.js';
export { type Diagnostic, DsnParseError } from './dsn/diagnostics.js';
export type { DsnDocument } from './dsn/document.js';
export { parseDsn } from './dsn/parse.js';
export type { NetConnectivity } from './model/board.js';
export { UnsupportedBoardError } from './model/build-board.js';
export type { CreepageRule, DiffPairRule, LengthRule, MatchGroupRule, NetClassRule, RuleOptions } from './model/rules.js';
export type { RouteProgress } from './router/route.js';
export type { ConstraintIssue, ConstraintKind, VerifyReport, Violation } from './verify/report.js';
export { type AutorouterClient, createWorkerClient } from './worker/client.js';
export { BusyError, type Request, type Response, type SerializableOptions } from './worker/protocol.js';

export const VERSION = '0.1.0';
