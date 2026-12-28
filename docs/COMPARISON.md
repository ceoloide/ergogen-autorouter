# Why ergogen-autorouter exists and how it compares

This document explains why `ergogen-autorouter` was built, what PCB workloads it targets, where its limits sit, and how it compares to other open-source routing tools.

## Why this router exists

[Ergogen UI](https://github.com/ceoloide/ergogen-gui) generates KiCad keyboard PCBs inside a static web application under the MIT license. Users previously had to download a `.kicad_pcb`, open desktop KiCad, export a Specctra DSN, install Java, run Freerouting, import the SES, and run DRC by hand.

Two blockers prevented embedding existing desktop routers inside Ergogen UI. Freerouting is licensed under GPL-3.0 and requires a Java runtime, which cannot run inside a standard MIT browser app. Desktop plugins such as KiCad's built-in router and OrthoRoute require a native KiCad installation and local hardware access.

`ergogen-autorouter` solves that gap as a zero-dependency, MIT-licensed TypeScript library that accepts KiCad files or Specctra DSN directly in a browser Web Worker.

## Optimized for mechanical, ergonomic, and split keyboards

General PCB autorouters optimize for rectangular dev boards, arbitrary BGA fans, or automated trace aesthetics. `ergogen-autorouter` focuses on the five constraints that show up repeatedly in Ergogen and DIY mechanical keyboard designs.

### Rotated and splayed footprints

Ergonomic split keyboards place keyswitches, diodes, and thumb clusters at arbitrary angles (often 5°, 15°, or continuous curves) and off-grid coordinates. Coarse track grids and channel routers break when pads no longer line up with horizontal or vertical rows.

`ergogen-autorouter` uses a uniform fine lattice anchored at the DSN origin, paired with straight off-lattice entry segments calculated against the exact pad shapes. Every rotated pad is transformed once with deterministic polynomial trigonometry and snapped to a 100 nm integer grid.

### Reversible footprints with pre-existing copper

Reversible Ergogen footprints embed pre-routed copper jumpers and pad-to-pad tracks so a single PCB works on both the left and right halves of a split keyboard. Many autorouters either rip up input traces or refuse to start paths inside existing copper.

In `ergogen-autorouter`, every wire and via in a DSN `(wiring ...)` section is immutable regardless of its `type`. The router treats those traces as valid connection endpoints for their own net, routes around them for other nets, echoes them with `(type protect)` in the SES, and leaves them untouched in `.kicad_pcb`.

### Two-layer and four-layer keyboard layouts

DIY keyboards typically combine a 2-layer or 4-layer stackup with dense switch matrices, a microcontroller breakout, USB or TRRS connectors, interior `Edge.Cuts` LED slots, and unplated mounting holes. Separate `edgeClearance` and `holeClearance` options let you match fabrication limits cleanly around cutouts and screw holes without enlarging every trace clearance.

Across the 107 keyboard boards in `ergogen-bench`, the recorded median route time is 5.11 s (see [docs/PERF_COMPARISON.md](PERF_COMPARISON.md)). Corney Island Wireless routes in 2.92 s and Corney Island Wired routes in 18.46 s.

### Browser Web Worker pipeline and determinism

Interactive keyboard generators need responsive UIs and reproducible bug reports. Because the core library uses zero Node built-ins, zero native modules, and zero WebAssembly, you can bundle `@ceoloide/ergogen-autorouter` into any browser app with no server backend.

The router yields every 50 ms, checks `AbortSignal` on each yield, and reports live phase progress. When you omit `timeLimitMs`, runs with the same input, options, and library version emit byte-identical SES output in both Node and browser engines.

### Direct KiCad round-trip without local KiCad

Most web tools stop at DSN generation because KiCad does not ship in the browser. The `@ceoloide/ergogen-autorouter/kicad` entry point parses `.kicad_pcb` (versions 8, 9, and 10), resolves `.kicad_pro` net classes and patterns, lowers `.kicad_dru` custom rules to `RuleOptions`, exports Specctra DSN, and appends only the newly routed tracks and vias back into the original board text.

## Trade-offs and what it is not optimized for

Every routing architecture trades off some goals for others. Know these limits before choosing `ergogen-autorouter` for a board.

- **Minimal trace cleanup, not trace aesthetics.** The cleanup pass merges collinear segments and prunes dead branches. There is no pull-tight pass, no arc tracks, no teardrop generator, and no via-count optimizer. Routes are electrically clean rather than hand-crafted.
- **Direct KiCad export covers 1 to 4 copper layers and through vias.** `@ceoloide/ergogen-autorouter/kicad` rejects boards with more than 4 copper layers, arc tracks, and blind, buried, or micro vias. Through Specctra DSN and `RuleOptions`, the core router does support more than 4 layers, blind and buried vias, differential pairs, length matching, and creepage rules.
- **Zones are not refilled automatically.** `applySesToKicadPcb` appends `(segment ...)` and `(via ...)` items without touching zone fills. Open the routed board in KiCad and press `B` to refill zones before running KiCad DRC or exporting Gerbers.
- **CPU-only search struggles on extreme stress boards.** Dense multi-hundred-net DDR or BGA boards can exhaust node-expansion budgets or stall during regional refinement. Four of the 32 baseline-clean deferred stress boards recorded in `bench/deferred-ledger.json` remain partially unrouted (`Aleste-520EX_aleste`, `Own-Mailbox-Hardware_pierre`, `RainbowFox_RainbowFox`, and `kitspace_Unifying`).
- **Plated pad drill clearance is not checked from DSN.** Specctra DSN omits drill diameters for plated pads, so `holeClearance` covers unplated holes only. KiCad DRC still checks plated pad drill clearance after import.

## Comparison with other open-source PCB routers

| Tool | License | Language and runtime | Browser support | Primary formats | Routing approach | Pre-existing copper |
| --- | --- | --- | --- | --- | --- | --- |
| `ergogen-autorouter` | MIT | TypeScript, zero runtime deps | Yes, Web Worker | `.kicad_pcb`, `.kicad_pro`, `.kicad_dru`, Specctra DSN and SES | Uniform fine lattice with exact geometry and PathFinder negotiation | Immutable, echoed, used as endpoints |
| Freerouting | GPL-3.0 | Java | No | Specctra DSN and SES, KiCad IPC | Gridless shape-based routing with pull-tight optimization | Preserves fixed and protected wiring |
| KiCad Push-and-Shove | GPL-3.0 | C++ inside KiCad | No | `.kicad_pcb` | Interactive shove, walkaround, and drag routing | Edited directly by the user |
| `@tscircuit/capacity-autorouter` | MIT | TypeScript | Yes | Circuit JSON (DSN via `@tscircuit/dsn-converter`) | Multi-stage capacity and hypergraph pipeline | Targeted at code-generated boards |
| OrthoRoute | MIT | Python and C++ with GPU (CUDA or Apple Silicon) | No | KiCad IPC | GPU-accelerated Manhattan lattice PathFinder with blind and buried vias | Keeps existing copper context via KiCad IPC |

### Freerouting

Freerouting is the standard desktop autorouter for KiCad users. It runs a gridless shape-based engine with a pull-tight optimizer and an interactive desktop GUI.

Choose Freerouting when you are working on the desktop, can accept a GPL-3.0 external tool and Java runtime, and want smoother diagonal traces from a pull-tight optimizer. Choose `ergogen-autorouter` when you need an MIT browser library, zero external runtimes, direct `.kicad_pcb` round-tripping in JavaScript, deterministic output, or faster turnaround on typical 2-layer and 4-layer boards. See [docs/PERF_COMPARISON.md](PERF_COMPARISON.md) for the recorded speed comparison against single-threaded Freerouting 2.6.0.

### KiCad built-in Push-and-Shove Router

KiCad's interactive router is not a batch autorouter. It runs inside Pcbnew and lets a designer drag, shove, and tune tracks with immediate visual feedback.

The two tools complement each other in an Ergogen workflow. Use `ergogen-autorouter` to route the repetitive switch matrix, controller fanout, and reversible keyboard connections automatically. Open the resulting `.kicad_pcb` in KiCad to refill zones, inspect sensitive signals, and tweak aesthetics with the push-and-shove router.

### tscircuit autorouter (`@tscircuit/capacity-autorouter`)

The tscircuit autorouter is also MIT-licensed and written in TypeScript for browser execution. It uses a multi-stage pipeline based on capacity estimation and hypergraphs to route Circuit JSON boards authored in tscircuit's React and TypeScript ecosystem, with Specctra DSN conversion available through a separate package (`@tscircuit/dsn-converter`).

Choose `@tscircuit/capacity-autorouter` when your project already lives in tscircuit and uses Circuit JSON. Choose `ergogen-autorouter` when your pipeline produces KiCad `.kicad_pcb` or Specctra DSN files, relies on zero runtime dependencies, needs immutable reversible-footprint wiring preserved untouched, or wants an independent built-in verifier that guarantees zero router-introduced clearance violations against KiCad's rules.

### OrthoRoute

OrthoRoute is an MIT-licensed KiCad IPC plugin built for very large, highly regular multi-layer boards such as dense backplanes and BGA escapes. It accelerates PathFinder over a rigid alternating horizontal and vertical Manhattan lattice using CUDA or Apple Silicon GPUs, relying heavily on blind and buried vias.

Choose OrthoRoute when you have a local GPU, run desktop KiCad, and need to route massive high-layer boards with thousands of regular connections. Choose `ergogen-autorouter` when your targets are 2-layer and 4-layer splayed or rotated keyboards, CPU-only CI runners, or browser Web Workers.
