# ABU — Auto Battler Universe

Open system for browser auto-battlers with **data-only** collections and a Rust/Wasm rules core. The product identity is ABU; Ember Frontier remains the default game collection.

The bundled mod and local WASM support the offline match path. A separate
loopback-only Rust server can be run for private two-client multiplayer tests;
production registers an app shell so a returning player can reload without network;
the [release QA matrix](docs/qa/release-matrix.md) remains authoritative.

- Spec: [`docs/superpowers/specs/2026-07-18-tft-modular-mvp-design.md`](docs/superpowers/specs/2026-07-18-tft-modular-mvp-design.md)
- DoD: [`docs/superpowers/plans/mvp-dod-checklist.md`](docs/superpowers/plans/mvp-dod-checklist.md)
- Release pipeline: [`docs/release.md`](docs/release.md)
- Open collections: [`docs/open-collections.md`](docs/open-collections.md)
- External source imports: [`docs/source-imports.md`](docs/source-imports.md)

## Requirements

| Tool | Notes |
|------|--------|
| **Rust** | Stable toolchain. Rust commands use the repository Windows linker configuration; see [Windows Rust note](#windows-rust-note). |
| **wasm-pack** | Recommended version: 0.13.1 (`cargo install wasm-pack --version 0.13.1`) |
| **Node.js** | 20+ |
| **pnpm** | Via Corepack: `corepack enable` then use `corepack pnpm` (avoids global shim EPERM on some Windows setups) |

Ensure Cargo binaries are on `PATH` (PowerShell session example):

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;" + $env:Path
```

## Dev

From the repo root:

```powershell
# install JS workspace
corepack pnpm install --frozen-lockfile

# verify
cargo test -p engine-core
corepack pnpm --filter @tft/plugin-loader test
corepack pnpm --filter validator-cli start -- ../../mods/reference-mod
# The root shortcut validates the default reference fixture:
# corepack pnpm validate-mod

# browser slice (regenerate tracked WASM after Rust changes)
corepack pnpm build:wasm
corepack pnpm bundle-mod
corepack pnpm dev
```

Open the Vite URL (usually `http://localhost:5173`). The default pack is
Ember Frontier (`reference_embers`), sourced from `mods/reference-mod` and
emitted to `reference-mod.json`. Shop → place units → end
phase → combat → HUD shows `state_hash`. The bundled mod and local WASM are the
runtime inputs for the match; this does not claim that the development server
itself is an installable offline shell.

### Local Arena · eight seats

Choose **Arena · 8 assentos** in the lobby to play locally against seven
deterministic opponents. The engine schedules four pairings per round; each
seven-round cycle covers every opponent once. Eliminated seats leave the shared
arena, and a surviving seat can face an eliminated seat's saved board as a
ghost without taking damage from that fight. Match seed and commands are
included in replay schema v2; duel replays continue to use schema v1.

### Local private multiplayer server

The repository also contains a development-only HTTP/WebSocket server for two
local clients. It binds to loopback and uses the forgeable
`X-TFT-Test-Player` header as test identity; it must not be exposed publicly.

O módulo `src/multiplayer/local-client.ts` fornece um transporte TypeScript
opt-in para esse servidor: cria salas por HTTP e abre o WebSocket com handshake,
resync, comandos e mensagens autoritativas tipadas. No navegador, a criação usa
`X-TFT-Test-Player`; o WebSocket nativo não permite esse header customizado, então
usa o room ID para localizar uma sala existente e valida a identidade no primeiro
`hello` versionado (a query `identity` é apenas uma conveniência de teste). O
lobby padrão continua offline e não ativa esse transporte sozinho.

```powershell
cargo run -p multiplayer-server --bin local-server -- --bind 127.0.0.1:8788
```

O servidor remove salas que ficaram sem conexões por 30 minutos para não
consumir o limite de 64 salas indefinidamente. Em testes rápidos, esse prazo
pode ser reduzido com `--room-idle-seconds 10`; salas com qualquer aba ativa
continuam preservadas.

Create a room with `POST /v1/rooms`, header `X-TFT-Test-Player: alice`, and JSON
`{"opponent_id":"bob","mod_hash":"<sha256>","bundle":<validated-bundle>}`.
The bundle is optional only when the selected hash is already registered on the
same server. Rust validates the data-only bundle, recomputes its canonical hash,
and binds that plugin to the room. A participant can call
`GET /v1/rooms/<room_id>` before the WebSocket; the client validates and caches
the returned bundle, then sends `hello.mod_hash` matching the room. A missing
local pack is therefore downloadable for a private room, while a hash mismatch
or invalid bundle fails closed. Connect both players to
`/v1/rooms/<room_id>/ws` and send the versioned `hello` message first. Rooms and
replays exist only in process memory and disappear when the server stops.

The browser checks this contract with two independent Chromium contexts:

```powershell
corepack pnpm test:multiplayer
corepack pnpm test:multiplayer:any-pack
```

The local transport is a development/private loopback feature. It is not an
internet lobby, does not authenticate the forgeable test identity, and does not
turn a third-party pack into an endorsed or publicly distributable collection.
The repository now contains a separate public-service binary with OIDC/JWKS,
PostgreSQL-backed matchmaking and recovery, HTTPS/WSS proxy checks, eight-seat
queueing, one-use WebSocket tickets, and a browser lobby for players and
spectators. At the end of a public match, a participant downloads the signed
result, checks it against the public key pinned in the web build, replays it in
the local engine, verifies the final state hash, and saves the validated replay
in the local library. Spectators do not receive that private replay. This is an
integration path, not a production launch: both client and service require an
explicit matchmaking enable flag, and the deployment values, trusted proxy,
active-match reconnection, retention policy, observability, and legal policy
still need operational completion. See
[`docs/public-multiplayer-operations.md`](docs/public-multiplayer-operations.md).
Keep the development-only `local-server` loopback-bound; never expose it to the
internet.

After the handshake, the lobby can open the authoritative match surface. The
server sends a full snapshot with every accepted command, so the browser renders
state confirmed by the public server and does not run a second online
simulation. Importing/exporting a remote replay envelope remains a later slice;
the participant's validated result is already available in the local replay
library.

### Product surfaces

The browser client is intentionally split into product layers:

- `/` is the public landing page;
- `/docs/*` is the format/import/replay documentation;
- `/app/*` is the local-first client with home, play, collections, Workshop,
  replays, profile and settings;
- `/match` is the focused match surface with board, shop, lobby and combat
  presentation.

Public pages (`/` and `/docs/*`) render without initializing Wasm; the engine
module graph loads only on play, lobby, or match routes.

### Route inventory

| Route | Surface |
|-------|---------|
| `/` | Public landing (hero, product story, collections, Workshop, determinism) |
| `/docs` | Documentation index |
| `/docs/mod-schema` | Mod schema reference + manifest example |
| `/docs/assets` | Asset contract + procedural fallback |
| `/docs/import` | ZIP/URL import flow + publish checklist |
| `/docs/replays` | Deterministic replay envelope + limits |
| `/app` | Client home |
| `/app/collections`, `/app/collections/:id` | Pack library + detail |
| `/app/workshop` | Pack authoring + import |
| `/app/lobby` | Local room setup |
| `/app/match`, `/app/match/:id` | Match shell (engine boots here) |
| `/app/replays`, `/app/replays/:id` | Replay history + detail |
| `/app/profile`, `/app/settings` | Profile + settings |

### Browser package checks

```powershell
pnpm --dir packages/client-ui test
pnpm --dir packages/client-ui run typecheck
pnpm --dir packages/client-ui run build
```

For a quick UI-only test, `npm run dev` from the repository root starts the
client through Corepack. `npm --prefix packages/client-ui test`, `npm --prefix
packages/client-ui run typecheck` and `npm --prefix packages/client-ui run build`
validate the browser package without changing pack data.

### Useful root scripts

| Script | What it does |
|--------|----------------|
| `corepack pnpm test` | Recursive package tests (loader, etc.) |
| `corepack pnpm validate-mod` | Validator CLI on the default playable `mods/reference-mod` collection |
| `corepack pnpm validate-reference-mod` | Validator CLI alias for the explicit Ember Frontier fixture |
| `corepack pnpm bundle-mod` | Validate and generate the default Ember Frontier bundle plus its integrity report |
| `corepack pnpm check:bundle` | CI check that the checked-in bundle and report are current and deterministic |
| `corepack pnpm test:bundle` | Deterministic bundler and asset-contract tests |
| `corepack pnpm build:wasm` | `wasm-pack` release build (recommended 0.13.1) that regenerates the tracked package at `packages/client-ui/src/wasm-pkg` |
| `corepack pnpm vercel:build` | regenerate WASM and bundle, then build Vite for deployment |
| `corepack pnpm dev` | Vite dev server for `client-ui` |
| `cargo test -p engine-core` | Engine unit + determinism + economy tests |

### Windows Rust note

The repository-local linker configuration currently allows Rust tests and the
local server binary to run on this Windows environment. If a fresh machine
reports missing `-lgcc_eh` or `-lgcc`, repair the toolchain configuration and do
not treat `cargo check` as a substitute for tests.

## Layout

```
crates/engine-core     # pure Rust match rules, hash, replay
crates/engine-wasm     # wasm-bindgen bridge
packages/plugin-schema # JSON Schema + limits
packages/plugin-loader # validate/load zip & dir (no code execution)
packages/client-ui     # thin offline UI
tools/validator-cli    # CI-friendly pack validation
tools/bundle-mod.mjs   # packs default Ember Frontier → public JSON
mods/reference-mod     # default browser pack and original sample fixture
```

## Open collections and safety

- Packs are **JSON data only** — no plugin script execution paths.
- A collection can represent any setting its author is allowed to distribute,
  including a private collection shared directly between friends. The repository
  and default deployment do not host or endorse third-party catalogs.
- Content policy is layered — see [`docs/open-collections.md`](docs/open-collections.md):
  open software (L0), local/community pack (L1), hash-addressed references
  (L2), and public distribution via registry/hosting/marketplace (L3).
  Keeping or sharing a pack locally (L1) is not redistribution, and no L1/L2
  material reaches L3 without provenance review, attribution, moderation and
  a documented takedown process.
- Collection authors are responsible for the names, images, licenses and rights
  of the data they distribute. Unreviewed third-party material stays out of the
  default bundle and any hosted listing until the L3 review is recorded;
  local fixtures keep explicit `UNVERIFIED_THIRD_PARTY_REVIEW_REQUIRED`
  provenance. This document is not legal advice.

URL imports are explicit and same-origin only. Public multiplayer has a
separate build-time `connect-src` policy for configured OIDC/API HTTPS and WSS
origins; it does not widen pack imports. Use a local ZIP for a community pack
hosted on a different origin.

### Pack hash contract

`modHash` is the canonical semantic hash of the normalized JSON bundle. JSON loads
accept `expectedHash` only as that semantic hash. ZIP and URL loads accept either
the semantic `modHash` or the full file `contentHash`; successful ZIP loads cache
validated records under both aliases, while content-key records retain and verify
the complete file map.

### Static bundle and deployment integrity

`tools/bundle-mod.mjs` produces the static `reference-mod.json` and the stable
`reference-mod.integrity.json` report. The report contains the semantic `modHash`,
full source `contentHash`, generated bundle byte size/SHA-256, and sorted per-file
source hashes; it contains no timestamps or absolute paths, so it is suitable for
CI comparisons.

The static JSON format deliberately rejects every source file that it cannot
represent, including all `assets/` files; a root `README.md` is allowed as
documentation-only metadata. This is an explicit asset contract:
asset-bearing packs must be distributed as ZIPs, whose loader preserves and hashes
the complete file map. A rejected pack never replaces an existing bundle or report.
Use `corepack pnpm check:bundle` to fail CI when either generated artifact is
missing or stale. The repository-root `vercel.json` regenerates the bundle before
the Vite build; deployments configured with a different Vercel project root are
supported only when their equivalent prebuild runs both `corepack pnpm build:wasm`
and `corepack pnpm bundle-mod` before the client build. An isolated
`packages/client-ui` root is not sufficient.

### Engine replay format

See [`docs/replay.md`](docs/replay.md) for the portable JSON command-log format,
explicit schema/mod hash/engine compatibility metadata, validated import and
execution APIs, and legacy `mod_id` compatibility.
