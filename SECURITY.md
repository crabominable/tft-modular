# Security policy

Report vulnerabilities privately to the repository maintainer before opening
a public issue. Include reproduction steps, affected file or URL, impact and
the smallest safe proof of concept.

The highest-risk surfaces and required controls are:

- Pack supply chain: dependencies and imported packs are untrusted; keep lock
  files, verify hashes/integrity, validate schemas and never execute pack code.
- ZIP/SVG: reject traversal, oversized archives and active SVG content; treat
  every extracted asset as data and serve it under the strict same-origin CSP.
- Replay import: enforce bounded payloads, command counts and hash/engine/pack
  identity checks before replaying; malformed records must be dropped without
  wiping valid siblings.
- Cache poisoning: cache only validated content under its canonical hash, keep
  selected/checkpoint entries protected, and delete IndexedDB plus service-worker
  caches during a confirmed local reset.
- URL import: it is an explicit user action and remains same-origin constrained
  by the browser CSP. A future server-side URL fetcher must add SSRF defenses
  (scheme/redirect policy, DNS-rebinding protection and private/link-local
  address blocking) before launch.
- XSS: use DOM text APIs for pack/replay values, do not inject untrusted HTML,
  and keep `script-src` and `style-src` free of `unsafe-inline` where the app
  contract permits it. The deployment CSP also sets `object-src 'none',
  base-uri 'self'` and `frame-ancestors 'none'`.
- Dynamic game styling: `ui/board.ts`, `ui/hud.ts` and `ui/shop.ts` retain the
  renderer-only `setStyle` escape hatch for bounded HP/XP widths and the finite
  cost palette. Public/client shell paths use classes or data attributes; this
  containment is not a claim that gameplay inline styles are fully compatible
  with strict `style-src` enforcement.
- Public multiplayer staging: the separate service now implements OIDC/JWKS,
  PostgreSQL persistence, one-use scoped tickets, trusted-proxy HTTPS/WSS,
  origin validation, rate limits, authoritative replay checks and spectator
  projections. This is source-level capability, not production readiness:
  provider/database/proxy inputs, reconnect deadline enforcement, bounded
  recovery, structured telemetry, retention, moderation and legal policy still
  require staging verification before public flags are enabled. See the
  public multiplayer operations guide.
- Local multiplayer server: `local-server` binds to loopback only and accepts
  `X-TFT-Test-Player` as a forgeable development identity. It has no TLS, real
  authentication or durable storage and must never be publicly exposed.
  Disconnected rooms expire from RAM after 30 minutes by default; a room with
  any live participant tab is retained. All state is lost on process restart.
  The browser transport is opt-in and must only target the loopback server; it
  does not turn the forgeable test identity into authentication. Browser room
  creation uses the test header, while browser WebSocket upgrades locate an
  existing room and validate `client_id` in the first versioned `hello`, because
  native browsers cannot set that custom header. Local CORS is limited to the
  two loopback Vite origins. This applies only to the local server; the distinct
  public-server proxy/origin checks must still pass against the real staging proxy.

The local metrics document is opt-in, bounded, and remote collection is
disabled by default. Reset requires confirmation and removes state, replay
checkpoints, mod cache and service-worker caches. Do not add script execution
to collections; data-only validation is an architectural security boundary.
