# TFT Modular — Product

## Register

product

## Users

- Strategy players who want to explore deterministic auto-battler collections and play locally with friends.
- Collection authors who create, validate, import, and share data-only packs.
- Technical users who inspect schemas, asset provenance, content hashes, match state, and deterministic replays.
- New visitors who need to understand the game and its current capabilities quickly.

## Product Purpose

TFT Modular is an open, browser-based system for creating, loading, playing, and replaying deterministic auto-battler collections. A collection supplies the setting and game data; the system supplies the client, validation, rules engine, and replay contracts. The local-first path works offline. Private two-player play is currently an opt-in loopback development flow, not public matchmaking or an internet lobby.

Success means a player can understand and complete the first match loop, a creator can diagnose and validate a collection without executable pack code, and a replay can identify the rules and content that produced its result.

## Brand Personality

Tactical, curious, precise, welcoming, and material: the product should feel like a living tactical table. Its voice is direct and calm, gives concrete next steps, and is transparent about state, errors, and what is or is not implemented. The intended emotions are curiosity, agency, and anticipation—not spectacle for its own sake.

## Anti-references

- Generic AI-generated landing pages, placeholder copy, and decorative UI that does not demonstrate a playable system.
- Administrative dashboards dressed up with neon or game terminology; the match should read as a game space, not a settings app.
- Clipped controls, overlapping labels, unjustified scrolling, dense nested cards, or technical logs that compete with the board.
- Vague claims of official content, complete collections, public distribution, or online multiplayer where those capabilities are not evidenced and available.
- Executable third-party packs or unreviewed third-party content represented as endorsed or approved for public distribution.

## Design Principles

1. Keep the board and the current player decision at the center of match play; expose one clear primary action for each state.
2. Make the game feel authored and tactile through meaningful collection identity, readable combat feedback, and purposeful motion—not decoration that obscures play.
3. Reveal technical detail progressively. Logs, hashes, and replay evidence remain inspectable without displacing the board or the next action.
4. Be precise and honest: show authoritative state, make local/private limits explicit, and never promise behavior that cannot be demonstrated.
5. Treat collections as data, preserve provenance and attribution, and fail closed when a pack is invalid or incompatible.

## Accessibility & Inclusion

Use WCAG 2.2 AA as the product gate for contrast, focus, keyboard operation, and reflow. Interactive targets in gameplay should be at least 44px where practical. Do not communicate state by color or animation alone. Respect reduced-motion preferences while retaining every essential state change and combat result. Prevent clipping and horizontal overflow at supported viewport sizes.
