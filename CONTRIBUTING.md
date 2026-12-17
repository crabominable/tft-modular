# Contributing

1. Keep the engine deterministic and data-only at the collection boundary.
2. Add a regression test before changing behavior.
3. Run `corepack pnpm test`, `corepack pnpm check:bundle` and
   `corepack pnpm --filter client-ui typecheck` before opening a change.
4. Do not add collection names, images or fonts without recording provenance
   and license information.
5. Keep generated WASM and default bundle changes reproducible.

Collection authors can contribute private or public packs without transferring
ownership of their setting to the project. The project may request provenance
and a removal path for anything published through a future hosted catalog.
