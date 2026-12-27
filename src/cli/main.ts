#!/usr/bin/env node
import { UsageError } from './args.js';
import { bench } from './bench/index.js';
import { kicad } from './commands/kicad.js';
import { route } from './commands/route.js';
import { verify } from './verify.js';

const USAGE = `usage:
  ergogen-autorouter route <in.dsn> -o <out.ses> [--seed <n>] [--max-passes <n>] [--effort-limit <n>] [--max-lattice-nodes <n>]
                           [--time-limit-ms <n>]
                           [--layer-direction <layer>=horizontal|vertical ...] [--rules <file.json>] [--edge-clearance <µm>]
                           [--hole-clearance <µm>] [--min-neck-width <µm>] [--json]
  ergogen-autorouter verify <board.dsn> [<board.ses>] [--rules <file.json>] [--edge-clearance <µm>] [--hole-clearance <µm>]
                            [--min-neck-width <µm>] [--json]
  ergogen-autorouter kicad export <board.kicad_pcb> -o <out.dsn> [--pro <file.kicad_pro>]
  ergogen-autorouter kicad apply <board.kicad_pcb> <routed.ses> -o <routed.kicad_pcb> [--pro <file.kicad_pro>] [--dru <file.kicad_dru>] [<rule flags>]
  ergogen-autorouter kicad route <board.kicad_pcb> -o <routed.kicad_pcb> [--pro <file.kicad_pro>] [--dru <file.kicad_dru>] [<flags of route>]
  ergogen-autorouter kicad pro <project.kicad_pro> [--json]
  ergogen-autorouter kicad dru <rules.kicad_dru> [--json]
  ergogen-autorouter bench manifest [--check] --pcbench-dir <dir> --baseline <json>
  ergogen-autorouter bench parse --pcbench-dir <dir> --ergogen-bench-dir <dir>
  ergogen-autorouter bench calibrate [--write-ledger] --pcbench-dir <dir> --baseline <json>
  ergogen-autorouter bench access [--set <name>] --pcbench-dir <dir>
  ergogen-autorouter bench route --set <name> --pcbench-dir <dir> [<bench route flags>]
  ergogen-autorouter bench route (--ergogen-set <name> | --board <id> ...) --ergogen-bench-dir <dir> [<bench route flags>]
  ergogen-autorouter bench kicad-export (--ergogen-set <name> | --board <id> ...) --ergogen-bench-dir <dir>
                                       [--variant committed|kicad10|both]
  ergogen-autorouter bench kicad-roundtrip (--ergogen-set <name> | --board <id> ...) --ergogen-bench-dir <dir>
                                          [<bench kicad-roundtrip flags>]
bench flags:
  --pcbench-dir <dir> (env PCBENCH_DIR)  --ergogen-bench-dir <dir> (env ERGOGEN_BENCH_DIR)
  --baseline <json> (env PCBENCH_BASELINE_JSON)
  --set <name>  --ergogen-set <name> (group from boards/groups.json or required|harvest|split|diy|gated|all)
  --board <id> (repeatable)  --jobs <n>  --out <dir> (default bench-out)
bench route flags:
  --edge-clearance <µm>  --hole-clearance <µm>  --repeat <n>  --min-clean <0..1> (default 1)  --report-only
  --effort-limit <n>  --max-passes <n>  --max-lattice-nodes <n>  --timeout-seconds <n>  --ledger <file.json>
bench kicad-roundtrip flags:
  --variant committed|kicad10|both (default committed)  --dru (with the board's .kicad_dru)  --edge-clearance <µm>
  --hole-clearance <µm>  --repeat <n>  --report-only
rule flags of route, verify and kicad apply:
  --rules <file.json>  RuleOptions as JSON, lengths in µm; the other rule flags override it
  --edge-clearance <µm>  --hole-clearance <µm>  --min-neck-width <µm>
rule layers, each over the one before:
  kicad export, route and apply use the sibling <board>.kicad_pro if present unless --pro is given
  kicad route and kicad apply: KiCad's defaults (edge 500 µm, hole 250 µm), .kicad_pro, --dru, --rules, the other rule flags
  bench route of ergogen-bench: a minimum width of 200 µm, the rule_profile of board.json, its .kicad_dru if present, the flags
  bench kicad-roundtrip: KiCad's defaults, the rule_profile of board.json, its .kicad_pro if present, its .kicad_dru with --dru, the flags
exit codes: 0 complete, clean or gate met, 1 partial, not clean or gate missed, 2 usage or input error`;

async function main([command, ...args]: readonly string[]): Promise<number> {
  if (command === 'route') return route(args);
  if (command === 'verify') return verify(args);
  if (command === 'kicad') return kicad(args);
  if (command === 'bench') return bench(args);
  throw new UsageError(command === undefined ? 'a command is needed' : `unknown command "${command}"`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  if (error instanceof UsageError) console.error(USAGE);
  // Not 1, which a caller would read as a result.
  process.exitCode = 2;
}
