# AGENTS.md — ergogen-autorouter

## Strict Clean-Room Policy (MANDATORY)

`ergogen-autorouter` is a **clean-room MIT-licensed TypeScript** PCB autorouting library intended for bundling inside the MIT-licensed Ergogen Web UI (`ceoloide/ergogen-gui`).

- **NEVER** read, inspect, quote, translate, port, or derive code from Freerouting's source code (`~/GitHub/freerouting/src/` or any GPL-licensed router repository).
- **ALLOWED inputs:**
  - Public Specctra DSN and SES format specifications.
  - Standard PCB routing academic literature and general computational geometry / pathfinding / rip-up-and-retry / negotiation-based routing algorithms (Lee/maze routing, A*, PathFinder negotiated congestion, push-and-shove, shape-based routing, R-tree/BVH spatial indexing).
  - Black-box test fixtures (`.dsn` inputs) and black-box benchmark score metadata from PCBench (`~/GitHub/freerouting/scripts/benchmark/fixtures/PCBench` and `scripts/benchmark/results/`) and `ceoloide/ergogen-bench`.
  - Public KiCad 10 file format specifications (only when the post-parity KiCad 10 I/O phase begins).
- Do not copy GPL-licensed code or GPL-licensed dependencies into this repository. Every runtime dependency must be MIT/Apache-2.0/BSD/ISC compatible (prefer zero runtime dependencies in the core library).

## Architecture & Runtime Requirements

- **Pure TypeScript (`strict: true`), zero native/WASM dependencies.**
- **Browser Web Worker first:** The core library (`src/`) MUST NOT import Node-only built-ins (`node:fs`, `node:path`, `node:worker_threads`, etc.). Keep Node CLI / benchmark runners strictly separated under `src/cli/` (or `cli/`).
- **Ergogen UI ready:** Expose a clean ESM API with typed options, deterministic seeded execution, progress callbacks, and cooperative cancellation (`AbortSignal`).
- **Scope & Phasing:**
  1. **Core Autorouter (Specctra `.dsn` -> `.ses`)**: Parity with Freerouting on in-scope PCBench boards (0 unrouted connections and 0 DRC/clearance violations wherever Freerouting succeeds, independent of trace length or byte-for-byte path matching) AND full clean routing of Corney Island Wired and Corney Island Wireless (`ceoloide/ergogen-bench`).
     - Optimizer and Fanout are NOT critical features; implement only minimal escape/cleanup when required to achieve clean routing completion.
     - Pre-existing wires in `(wiring ...)` MUST be preserved and integrated into net connectivity (critical for Ergogen reversible keyboard footprints).
     - Leave non-DIY-keyboard features (differential pairs, length matching, creepage, blind/buried vias, >4 layers, extreme stress tier S) deprioritized until the final phase.
  2. **KiCad 10 I/O (ONLY after Phase 1 parity + Corney Island pass):** Do NOT implement KiCad `.kicad_pcb` -> `.dsn` export or `.ses` -> `.kicad_pcb` import until Phase 1 parity is achieved. When implemented, target **KiCad 10** exclusively (even if Ergogen currently emits KiCad 8).
  3. **Deferred Advanced Features (Final Phase):** Differential pairs, length matching, creepage, blind/buried vias, 6+ layers, Tier S stress boards.

## Verification & Quality Gates

Before opening or updating any PR:
- `pnpm typecheck` passes with zero errors.
- `pnpm test` passes with zero failures.
- `pnpm build` succeeds cleanly (validating browser-safe ESM bundle + declarations).
- No `any`, no suppressed type errors, no skipped/weakened tests.
- Every routing feature must include deterministic unit tests AND verified DSN -> SES + DRC tests.
- Never commit outer-loop scripts, quota readings, local hostnames, or credentials into this repository (outer-loop tooling belongs in `ceoloide/ergogen-home`).
