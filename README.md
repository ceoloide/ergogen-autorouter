# ergogen-autorouter

`ergogen-autorouter` is an MIT-licensed PCB autorouter written in pure TypeScript. It targets developers building mechanical, ergonomic, and split keyboard pipelines such as [Ergogen UI](https://github.com/ceoloide/ergogen-gui). It has zero runtime dependencies, zero native code, and zero WebAssembly, so it runs in both a browser Web Worker and Node.

The library reads either a KiCad `.kicad_pcb` board (with optional `.kicad_pro` project settings and `.kicad_dru` custom rules) or a Specctra DSN file. It emits a Specctra SES file, or writes routed segments and vias directly back into the `.kicad_pcb` file. An independent verifier checks every result, and the router drops any connection that would introduce a clearance violation.

## What it is optimized for

- **Rotated and splayed footprints.** Ergonomic split keyboards rotate switches, diodes, and thumb clusters to arbitrary angles such as 5° or 15° at off-grid coordinates. An origin-anchored fine lattice paired with exact off-lattice pad entries handles those placements without a rigid channel grid.
- **Reversible footprints with pre-existing copper.** Ergogen reversible footprints contain pre-routed wires and vias. The router treats all `(wiring ...)` items in a DSN as immutable, connects new tracks to them, and echoes them unchanged with `(type protect)`.
- **Two-layer and four-layer keyboard boards.** Switch matrices, controller breakouts, interior `Edge.Cuts` slots, and unplated mounting holes route cleanly with independent `edgeClearance` and `holeClearance` rules.
- **Browser Web Worker execution.** Cooperative yielding, `AbortSignal` cancellation, and live progress callbacks keep a browser UI responsive during routing runs that last several seconds.
- **Deterministic output.** With the same input, options, and library version, runs without `timeLimitMs` emit byte-identical SES output in both Node and browser JavaScript engines.

See [docs/COMPARISON.md](docs/COMPARISON.md) for trade-offs, limits, and when to choose a different router.

## Comparison with open-source alternatives

| Router | Runtime | License | Browser support | Primary input | Best fit |
| --- | --- | --- | --- | --- | --- |
| `ergogen-autorouter` | Pure TypeScript, zero dependencies | MIT | Yes, Web Worker | `.kicad_pcb`, `.kicad_pro`, `.kicad_dru`, Specctra DSN | Ergogen and DIY mechanical keyboards in browser or Node apps |
| Freerouting | Java | GPL-3.0 | No | Specctra DSN, KiCad IPC | Desktop routing with a GUI and pull-tight trace optimization |
| KiCad Push-and-Shove | C++ inside KiCad | GPL-3.0 | No | `.kicad_pcb` | Interactive hand routing and final trace cleanup |
| `@tscircuit/capacity-autorouter` | TypeScript | MIT | Yes | Circuit JSON (DSN via `@tscircuit/dsn-converter`) | Programmatic React and TypeScript boards in tscircuit |
| OrthoRoute | Python and C++ with GPU (CUDA or Apple Silicon) | MIT | No | KiCad IPC | Very large multi-layer backplanes and dense BGA escapes |

See [docs/COMPARISON.md](docs/COMPARISON.md) for a full breakdown of how these tools compare.

## Install

The package is published as `@ceoloide/ergogen-autorouter` (version 0.1.0). Choose one installation method.

```sh
# From npm
pnpm add @ceoloide/ergogen-autorouter

# From a GitHub Release tarball (https://github.com/ceoloide/ergogen-autorouter/releases)
pnpm add ./ceoloide-ergogen-autorouter-0.1.0.tgz

# From source
pnpm install && pnpm build
```

The package is ESM only and needs no registry token. It provides three entry points:

- `@ceoloide/ergogen-autorouter` for DSN routing, verification, and creating a Web Worker client.
- `@ceoloide/ergogen-autorouter/worker` for the browser Web Worker module script.
- `@ceoloide/ergogen-autorouter/kicad` for direct `.kicad_pcb`, `.kicad_pro`, and `.kicad_dru` conversion.

The `ergogen-autorouter` CLI requires Node 22 or newer.

## Quick start

### Route a KiCad board in TypeScript

This example loads a `.kicad_pcb` board with optional project and custom rule files, routes it, and writes the new tracks and vias back into the board text.

```ts
import { autoroute } from '@ceoloide/ergogen-autorouter';
import {
	KICAD_DEFAULT_RULES,
	applySesToKicadPcb,
	kicadDruToRuleOptions,
	kicadPcbToDsn,
	mergeRuleOptions,
	parseKicadPro,
} from '@ceoloide/ergogen-autorouter/kicad';

const conversion = { project: proText };
const { project } = parseKicadPro(proText);
const dru = kicadDruToRuleOptions(druText);
const rules = mergeRuleOptions(
	KICAD_DEFAULT_RULES,
	project?.boardRules,
	dru.options,
	{ holeClearance: 280 },
);

const dsn = kicadPcbToDsn(pcbText, conversion);
const result = await autoroute(dsn, {
	...rules,
	layerDirections: { 'F.Cu': 'horizontal', 'B.Cu': 'vertical' },
});
const routedPcbText = applySesToKicadPcb(pcbText, result.ses, rules, conversion);
```

Open `routedPcbText` in KiCad and press `B` to refill copper zones before you run KiCad DRC or generate fabrication files.

### Route in a browser Web Worker

Run routing in a worker so long boards do not block the main thread.

```ts
import { createWorkerClient } from '@ceoloide/ergogen-autorouter';

const worker = new Worker(
	new URL('@ceoloide/ergogen-autorouter/worker', import.meta.url),
	{ type: 'module' },
);
const client = createWorkerClient(worker);
const controller = new AbortController();

try {
	const result = await client.route(dsnText, {
		edgeClearance: 500,
		holeClearance: 280,
		signal: controller.signal,
		onProgress: ({ phase, pass, netsRouted, netsTotal, conflicts }) => {
			console.log(phase, pass, `${netsRouted} of ${netsTotal}`, conflicts);
		},
	});
	console.log(result.status, result.report.unrouted);
} finally {
	client.dispose();
}
```

### Route from the command line

Build the repository or install the package globally, then run `ergogen-autorouter`.

```sh
# Route a KiCad board (reads sibling board.kicad_pro when present)
ergogen-autorouter kicad route board.kicad_pcb -o routed.kicad_pcb --dru board.kicad_dru

# Route a Specctra DSN file and verify the result
ergogen-autorouter route board.dsn -o board.ses --edge-clearance 500 --hole-clearance 280
ergogen-autorouter verify board.dsn board.ses --edge-clearance 500 --hole-clearance 280
```

## Benchmarks

On the 996 in-scope PCBench boards that Freerouting 2.6.0 routes cleanly, `ergogen-autorouter` routes 996 of 996 cleanly with a median time of 1.39 s against 13.01 s for single-threaded Freerouting 2.6.0 with its optimizer disabled (geometric mean ratio 0.086). On the 107 keyboard boards in `ergogen-bench`, `ergogen-autorouter` routes 105 of 107 cleanly at a 5.11 s median against 41.17 s (geometric mean ratio 0.124), including Corney Island Wireless (2.92 s) and Corney Island Wired (18.46 s), while 2 large footprint-demo boards hit the 600 s budget on both routers.

See [docs/PERF_COMPARISON.md](docs/PERF_COMPARISON.md) for hardware specs, methodology, per-tier tables, and caveats.

## Documentation

- [docs/COMPARISON.md](docs/COMPARISON.md) explains why this router exists, what keyboard workloads it optimizes for, its limits, and how it compares to other open-source autorouters.
- [docs/INTEGRATION.md](docs/INTEGRATION.md) shows how to embed the router in TypeScript, Web Workers, Ergogen reversible-footprint workflows, and CI pipelines.
- [docs/API.md](docs/API.md) documents every export, rule option, diagnostic code, KiCad rule lowering rule, worker message type, and CLI flag.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains the internal design, geometry model, lattice legality rule, routing engine, verifier, and browser purity checks.
- [docs/PERF_COMPARISON.md](docs/PERF_COMPARISON.md) reports recorded benchmark runs against Freerouting 2.6.0 and Web Worker overhead measurements.
- [CONTRIBUTING.md](CONTRIBUTING.md) explains local setup, clean-room rules, testing conventions, and benchmark commands for contributors.

## Clean-room policy and license

This repository is a clean-room implementation under the MIT license. No source code from Freerouting, any other GPL-licensed router, or KiCad was read, ported, or adapted. Development relies only on public Specctra DSN and SES specifications, public KiCad file format documentation, published routing and computational geometry algorithms (maze routing, A*, and PathFinder negotiated congestion), black-box test boards, and KiCad executed as a black-box application.

The library has zero runtime dependencies. Development tools use permissive licenses only. See [LICENSE](LICENSE).
