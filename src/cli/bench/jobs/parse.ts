import { isDeepStrictEqual } from 'node:util';
import type { DsnDocument } from '../../../dsn/document.js';
import { parseDsn } from '../../../dsn/parse.js';
import { writeDsn } from '../../../dsn/write.js';
import { EMPTY_WIRING } from '../../../model/board.js';
import { buildBoard } from '../../../model/build-board.js';
import { writeSes } from '../../../ses/write.js';
import { openCorpusFile } from '../corpus.js';
import type { BoardJob } from '../runner.js';

export interface ParseResult {
  /** The error diagnostics. The board was built iff there is none. */
  readonly errors: readonly string[];
  /** How often each warning occurs, by code. */
  readonly warnings: Readonly<Record<string, number>>;
  readonly pinRefs: number;
  readonly unresolvedPinRefs: number;
  /** The wires with `(type protect)` in an SES without routing. Only with the argument `echo`. */
  readonly protectedWires?: number;
  /** Present iff the DSN parsed: `same` if the text that `writeDsn` writes parses to the same document, otherwise why not. */
  readonly roundTrip?: string;
}

/** Builds the board of one DSN. Arguments: `root`, the corpus directory, and `echo`. */
export function run({ dsnPath, args }: BoardJob): ParseResult {
  const { document, diagnostics: parsed } = parseDsn(openCorpusFile([String(args['root'])], dsnPath));
  const built = document === undefined ? undefined : buildBoard(document);
  const diagnostics = [...parsed, ...(built?.diagnostics ?? [])];
  const warnings: Record<string, number> = {};
  for (const { severity, code } of diagnostics) if (severity === 'warning') warnings[code] = (warnings[code] ?? 0) + 1;
  const board = built?.board;
  return {
    errors: diagnostics.filter(({ severity }) => severity === 'error').map(({ code, path, message }) => `${code} at ${path}: ${message}`),
    warnings,
    pinRefs: document?.network.nets.reduce((sum, { pins }) => sum + pins.length, 0) ?? 0,
    unresolvedPinRefs: diagnostics.filter(({ code }) => code === 'pin-ref-unresolved').length,
    ...(args['echo'] === true && board !== undefined ? { protectedWires: countProtectedWires(writeSes(board, EMPTY_WIRING)) } : {}),
    ...(document === undefined ? {} : { roundTrip: roundTrip(document) }),
  };
}

/** `same` if `writeDsn` writes text that parses to the same document, apart from the unknown keywords that it leaves out. */
function roundTrip(document: DsnDocument): string {
  let text: string;
  try {
    text = writeDsn(document);
  } catch (error) {
    if (error instanceof RangeError) return error.message;
    throw error;
  }
  const reparsed = parseDsn(text).document;
  if (reparsed === undefined) return 'the written text does not parse';
  const same = isDeepStrictEqual({ ...reparsed, unknownKeywords: [] }, { ...document, unknownKeywords: [] });
  return same ? 'same' : 'the written text parses to a different document';
}

/** Counts in the text, not through the SES parser, which could share a mistake with the writer. */
function countProtectedWires(ses: string): number {
  return ses.split('\n').filter((line) => /^\s*\(wire .*\(type protect\)/.test(line)).length;
}
