import type { Diagnostic } from '../dsn/diagnostics.js';
import type { NetClassRule, RuleOptions } from '../model/rules.js';

/** Project dimensions in µm. Each field can be inherited independently. */
export interface KicadProNetClass {
  readonly name: string;
  readonly priority?: number;
  readonly width?: number;
  readonly clearance?: number;
  readonly viaDiameter?: number;
  readonly viaDrill?: number;
}

export interface KicadProPattern {
  readonly pattern: string;
  readonly netclass: string;
}

export interface KicadPro {
  readonly boardRules: RuleOptions;
  readonly classes: ReadonlyMap<string, KicadProNetClass>;
  readonly assignments: ReadonlyMap<string, readonly string[]>;
  readonly patterns: readonly KicadProPattern[];
}

type Fields = Readonly<Record<string, unknown>>;
const own = (fields: Fields, key: string): unknown => Object.hasOwn(fields, key) ? fields[key] : undefined;

function object(value: unknown, path: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new SyntaxError(`${path} must be an object`);
  return Object.fromEntries(Object.entries(value));
}

function array(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new SyntaxError(`${path} must be an array`);
  return value;
}

function string(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new SyntaxError(`${path} must be a string`);
  return value;
}

/** KiCad writes millimetres, sometimes with floating point residue. Zero means unset. */
function lengths<K extends string>(fields: Fields, keys: Record<K, string>): Partial<Record<K, number>> {
  const result: Partial<Record<K, number>> = {};
  for (const key in keys) {
    if (!Object.hasOwn(keys, key)) continue;
    const value = own(fields, keys[key]);
    if (value == null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value * 10_000)) throw new SyntaxError(`${keys[key]} must be a finite number in mm`);
    const um = Math.round(value * 10_000) / 10;
    if (um > 0) result[key] = um;
  }
  return result;
}

const warning = (message: string): Diagnostic => ({ severity: 'warning', code: 'pro-not-enforced', message });

function boardRules(root: Fields, diagnostics: Diagnostic[]): RuleOptions {
  const board = object(own(root, 'board') ?? {}, 'board');
  const settings = object(own(board, 'design_settings') ?? {}, 'board.design_settings');
  const rules = object(own(settings, 'rules') ?? {}, 'board.design_settings.rules');
  const options: RuleOptions = lengths(rules, { edgeClearance: 'min_copper_edge_clearance', holeClearance: 'min_hole_clearance' });
  const minimums = lengths(rules, {
    width: 'min_track_width', clearance: 'min_clearance', viaDiameter: 'min_via_diameter', viaDrill: 'min_through_hole_diameter',
  });
  if (Object.keys(minimums).length > 0) options.minimums = minimums;
  if (lengths(rules, { annular: 'min_via_annular_width' }).annular !== undefined) {
    diagnostics.push(warning('min_via_annular_width is not checked'));
  }
  return options;
}

function netClass(value: unknown, diagnostics: Diagnostic[]): KicadProNetClass {
  const fields = object(value, 'net_settings.classes entry');
  const name = string(own(fields, 'name'), 'class name');
  if (!name) throw new SyntaxError('class name must not be empty');
  const priority = own(fields, 'priority');
  if (priority != null && (typeof priority !== 'number' || !Number.isSafeInteger(priority))) throw new SyntaxError(`class "${name}" needs an integer priority`);
  const dimensions = lengths(fields, { width: 'track_width', clearance: 'clearance', viaDiameter: 'via_diameter', viaDrill: 'via_drill' });
  const { viaDiameter, viaDrill } = dimensions;
  if (viaDiameter !== undefined && viaDrill !== undefined) {
    if (viaDrill >= viaDiameter) throw new SyntaxError(`class "${name}": via_drill must be below via_diameter`);
  } else if (viaDiameter !== undefined || viaDrill !== undefined) {
    diagnostics.push(warning(`class "${name}": an incomplete via is omitted from RuleOptions. DSN export inherits the missing dimension`));
  }
  return { name, ...dimensions, ...(priority == null ? {} : { priority }) };
}

/** Reads the routing fields of a KiCad 8, 9 or 10 project. A syntax error leaves project absent. */
export function parseKicadPro(proText: string): { project?: KicadPro; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  try {
    const root = object(JSON.parse(proText), 'project');
    const rules = boardRules(root, diagnostics);
    const settings = object(own(root, 'net_settings') ?? {}, 'net_settings');
    const classes = new Map<string, KicadProNetClass>();
    for (const value of array(own(settings, 'classes') ?? [], 'net_settings.classes')) {
      const entry = netClass(value, diagnostics);
      classes.set(entry.name, entry);
    }
    const assignments = new Map<string, string[]>();
    for (const [net, value] of Object.entries(object(own(settings, 'netclass_assignments') ?? {}, 'netclass_assignments'))) {
      if (!net || value == null || value === '') continue;
      const names = array(value, `netclass_assignments["${net}"]`).flatMap((item) => item == null || item === '' ? [] : [string(item, 'assigned class')]);
      if (names.length) assignments.set(net, names);
    }
    const patterns: KicadProPattern[] = [];
    for (const value of array(own(settings, 'netclass_patterns') ?? [], 'netclass_patterns')) {
      const fields = object(value, 'netclass_patterns entry');
      const pattern = string(own(fields, 'pattern'), 'pattern');
      const netclass = string(own(fields, 'netclass'), 'netclass');
      if (pattern && netclass) patterns.push({ pattern, netclass });
    }
    return { project: { boardRules: rules, classes, assignments, patterns }, diagnostics };
  } catch (error) {
    diagnostics.push({ severity: 'error', code: 'pro-syntax', message: error instanceof Error ? error.message : String(error) });
    return { diagnostics };
  }
}

/** Standalone overrides for a DSN. Project-aware export already resolves class membership and inheritance. */
export function kicadProToRuleOptions(proText: string): { options?: RuleOptions; diagnostics: Diagnostic[] } {
  const { project, diagnostics } = parseKicadPro(proText);
  if (!project) return { diagnostics };
  const options = { ...project.boardRules };
  const classes = new Map<string, NetClassRule>();
  for (const { name, width, clearance, viaDiameter, viaDrill } of project.classes.values()) {
    const rule: NetClassRule = {};
    if (width !== undefined) rule.width = width;
    if (clearance !== undefined) rule.clearance = clearance;
    if (viaDiameter !== undefined && viaDrill !== undefined) rule.via = { diameter: viaDiameter, drill: viaDrill };
    if (Object.keys(rule).length === 0) continue;
    if (name === 'Default') options.allNetClasses = rule;
    else classes.set(name, rule);
  }
  if (classes.size) options.netClasses = Object.fromEntries(classes);
  return { options, diagnostics };
}

/** Whole-name wildcard match. Only * and ? are special. Retry from the latest star without regex backtracking. */
export function matchesNetPattern(pattern: string, netName: string): boolean {
  if (!pattern) return false;
  let p = 0;
  let n = 0;
  let star = -1;
  let start = 0;
  while (n < netName.length) {
    if (pattern[p] === '*') {
      star = p++;
      start = n;
    } else if (pattern[p] === '?' || pattern[p] === netName[n]) {
      p++;
      n++;
    } else if (star >= 0) {
      p = star + 1;
      n = ++start;
    } else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

type Dimensions = Required<Omit<KicadProNetClass, 'name' | 'priority'>>;
const rank = ({ priority }: KicadProNetClass): number => priority !== undefined && priority >= 0 ? priority : Infinity;

/** Resolve exact and wildcard assignments together, with Default always last. Omit netName for the structure defaults. */
export function resolveNetClass(project: KicadPro | undefined, netName: string | undefined, fallback: Dimensions): Dimensions & { name: string } {
  const names = new Set<string>();
  if (project && netName !== undefined) {
    for (const name of project.assignments.get(netName) ?? []) names.add(name);
    for (const { pattern, netclass } of project.patterns) if (matchesNetPattern(pattern, netName)) names.add(netclass);
  }
  names.delete('Default');
  const classes = [...names].flatMap((name) => project?.classes.get(name) ?? []);
  classes.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  const name = classes.map((entry) => entry.name).join(',') || 'kicad_default';
  const defaults = project?.classes.get('Default');
  if (defaults) classes.push(defaults);
  const field = (key: keyof Dimensions): number => classes.find((entry) => entry[key] !== undefined)?.[key] ?? fallback[key];
  return { name, width: field('width'), clearance: field('clearance'), viaDiameter: field('viaDiameter'), viaDrill: field('viaDrill') };
}
