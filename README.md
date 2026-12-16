# ergogen-autorouter

Clean-room MIT-licensed TypeScript Specctra DSN -> SES PCB autorouting library built for [Ergogen UI](https://github.com/ceoloide/ergogen-gui).

## Goals

- Pure TypeScript, zero native/WASM dependencies, Web Worker–ready for browser execution.
- Specctra `.dsn` input -> Specctra `.ses` output with built-in DRC and connectivity verification.
- Parity with Freerouting on in-scope PCBench boards (0 unrouted nets and 0 DRC violations wherever Freerouting succeeds) and full routing of Corney Island Wired & Wireless (`ceoloide/ergogen-bench`).
- Post-parity: KiCad 10 `.kicad_pcb` <-> DSN/SES conversion.

## Scripts

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```
