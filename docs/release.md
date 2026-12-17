# Release pipeline

The supported release path has nine gates (G0–G8):

1. G0 — frozen dependency install and pinned toolchain versions.
2. G1 — Rust formatting, workspace compilation, and tests on Linux CI.
3. G2 — JavaScript workspace, loader, importer, offline, and security tests.
4. G3 — pack validation and deterministic bundle integrity.
5. G4 — reproducible WASM and static bundle artifacts.
6. G5 — client typecheck, tests, and production build.
7. G6 — browser functional, visual, accessibility, motion, offline, and performance matrix.
8. G7 — local deploy smoke for headers, MIME, metadata, routes, and rollback behavior.
9. G8 — public multiplayer staging readiness: real OIDC/PostgreSQL/TLS proxy, eight network players, reconnect/recovery, spectator privacy, operations and policy gates.

G8 is a separate launch gate from the static client deploy. Keep public match
flags disabled until the real provider, SSL-verified database and trusted proxy
pass the scenarios in the public multiplayer operations guide, including
reconnect expiry, checkpoint recovery, rate limits, spectator privacy,
observability, retention and moderation/legal review. Source code or local mocks
alone do not pass G8.

The current evidence and explicit blockers are tracked in
[`docs/qa/release-matrix.md`](qa/release-matrix.md). Do not call the release
green while a row marked BLOCKED or a release blocker remains unresolved.
The command transcript and artifact hashes for the current candidate live in
[`docs/qa/release-evidence.md`](qa/release-evidence.md).

Run the local checks from the repository root with the pinned tools listed in
[`README.md`](../README.md):

```powershell
corepack pnpm install --frozen-lockfile
cargo fmt --all -- --check
cargo check --workspace --all-targets
cargo test --workspace
corepack pnpm test
corepack pnpm test:bundle
corepack pnpm test:import
corepack pnpm test:offline
corepack pnpm test:security
corepack pnpm validate-packs
corepack pnpm validate-mod
corepack pnpm --dir packages/client-ui typecheck
# Generate release artifacts before checking them.
corepack pnpm build:wasm
corepack pnpm bundle-mod
corepack pnpm check:bundle
# Build Vite only after the generated artifacts pass their check.
corepack pnpm --dir packages/client-ui build
git diff --check
```

`cargo check --workspace --all-targets` verifies Rust compilation and target
metadata but does not execute tests. `cargo test --workspace` must compile test
artifacts and then run the workspace tests; a linker failure while creating
those artifacts is not a test pass. Linux CI remains the release authority for
the Rust test gate. A local Windows run on 2026-09-28 also completed
`cargo test --workspace --all-targets` with exit 0; this does not replace CI.

The recommended Vercel configuration is the repository-root
[`vercel.json`](../vercel.json): set the Vercel project root directory to the
repository root, use its frozen install command, and use
`corepack pnpm vercel:build` as the build command. The entrypoint installs
wasm-pack 0.13.1 when needed, runs `corepack pnpm build:wasm`, runs
`corepack pnpm bundle-mod`, and builds `client-ui` with Vite. If a different
Vercel project root is used, it is supported only when that setup provides an
equivalent prebuild that regenerates both WASM and the reference bundle before
Vite. An isolated `packages/client-ui` root is not sufficient.

`corepack pnpm build:wasm` invokes `scripts/build-wasm.mjs` with wasm-pack 0.13.1,
`Cargo.lock`, release mode, and the web target. The generated browser package at
`packages/client-ui/src/wasm-pkg` is intentionally tracked so the browser has
its offline runtime assets. The separate wasm-pack output directory
`crates/engine-wasm/pkg` is ignored. CI regenerates the tracked package and
bundle, then runs `git diff --exit-code -- packages/client-ui/src/wasm-pkg mods`
to detect generated or source drift.

`corepack pnpm bundle-mod` writes `reference-mod.json` and
`reference-mod.integrity.json`. The report contains stable paths, semantic and
content hashes, byte counts, and sorted per-file hashes without timestamps or
machine-specific paths. `corepack pnpm check:bundle` compares both generated
files byte-for-byte in check mode and never regenerates them.

`corepack pnpm validate-mod` validates the same `mods/reference-mod` collection
that produces the default Ember Frontier browser bundle. The explicit
`validate-reference-mod` alias remains available for compatibility.

`corepack pnpm validate-packs` runs the public reference pack plus the configured
local/community integrity fixture. Local/community validation is a technical
L1/L2 integrity gate only; it never authorizes public distribution or changes the
default Ember Frontier bundle.

`corepack pnpm test:security` runs the bounded loader, importer, and offline
contracts. It is not a substitute for dependency vulnerability review:
`corepack pnpm audit --prod --audit-level high`, an SBOM generator, and a
license report must be captured separately when those tools are available.
CI runs the importer, offline contracts, and production dependency audit as
separate visible steps as well, so a future change cannot hide one of those
release signals behind the aggregate security script.

The Windows GNU linker failure recorded earlier in the QA history is historical.
The local 2026-09-28 `cargo test --workspace --all-targets` run exited 0 and
executed the native workspace tests. The release matrix still distinguishes
local verification from CI and production deployment gates.

The Vercel entrypoint invokes Corepack's pinned pnpm, verifies wasm-pack
0.13.1, regenerates WASM and the public bundle (including `--public`), and
then builds Vite. A local invocation is a smoke test only; it does not deploy.
Without `PUBLIC_SITE_URL`, local/preview builds intentionally leave the
sitemap empty rather than inventing a production origin.

G6 is evidence-driven: if Playwright/browser infrastructure is absent, record
each scenario as `UNAVAILABLE` and keep the release blocked. Historical manual
results must not be promoted to fresh PASS evidence. G7 must likewise be
local/read-only unless a separately authorized publication is requested.
