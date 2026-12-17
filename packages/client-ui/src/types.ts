/** Mirror of engine_core MatchSnapshot JSON. */

export type Phase = "shop" | "combat" | "match_end";

export type ShopOfferSnap = {
  def_id: string;
  cost: number;
} & Record<string, unknown>;

export type OwnedUnitSnap = {
  instance_id: number;
  def_id: string;
  cost: number;
  /** Missing only in snapshots produced before unit upgrades existed. */
  star?: number;
} & Record<string, unknown>;

export type BoardUnit = {
  instance_id: number;
  def_id: string;
  cost: number;
  /** Missing only in snapshots produced before unit upgrades existed. */
  star?: number;
  cell: [number, number];
} & Record<string, unknown>;

export type PlayerSnapshot = {
  player_id: number;
  hp: number;
  gold: number;
  xp: number;
  level: number;
  shop_ready: boolean;
  shop: Array<ShopOfferSnap | null>;
  bench: OwnedUnitSnap[];
  board: BoardUnit[];
} & Record<string, unknown>;

export type CombatEffectType = "DAMAGE" | "HEAL" | "SHIELD" | "STUN" | "STAT_MOD";

type CombatEventFields = {
  sequence: number;
  tick: number;
  source: number;
  target: number;
  amount: number;
  remaining_hp: number;
  remaining_shield: number;
} & Record<string, unknown>;

export type CombatDamageEvent = CombatEventFields & { effect_type: "DAMAGE" };
export type CombatHealEvent = CombatEventFields & { effect_type: "HEAL" };
export type CombatShieldEvent = CombatEventFields & { effect_type: "SHIELD" };
export type CombatStunEvent = CombatEventFields & { effect_type: "STUN" };
export type CombatStatModEvent = CombatEventFields & { effect_type: "STAT_MOD" };

/** The five event kinds currently emitted by the engine. */
export type KnownCombatEvent =
  | CombatDamageEvent
  | CombatHealEvent
  | CombatShieldEvent
  | CombatStunEvent
  | CombatStatModEvent;

/** An event kind introduced by a newer engine; fields are intentionally retained. */
export type FutureCombatEvent = CombatEventFields & { effect_type: string };

/** Parsed stream: known events are discriminated; future events remain open. */
export type ParsedCombatEvent = KnownCombatEvent | FutureCombatEvent;

/** Backward-compatible name for a parsed event from the engine stream. */
export type CombatEvent = ParsedCombatEvent;

export type MatchSnapshot = {
  phase: Phase;
  round: number;
  players: PlayerSnapshot[];
  scheduled_pairings?: Array<[number, number]>;
  /** New snapshots use a decimal string; safe numbers remain readable for legacy JSON. */
  state_hash: string | number;
  winner_player: number | null;
  /** Optional in legacy serde snapshots; consumers must handle undefined. */
  combat_events?: ParsedCombatEvent[];
  /** Result of the most recent combat, retained after the next shop opens. */
  last_combat_result?: { winner_player: number | null; pairings?: CombatPairingSnapshot[] } | null;
  /** Present only when the match was created with an explicit rule profile. */
  rule_profile_id?: string;
  rule_profile_digest?: string;
} & Record<string, unknown>;

export type CombatPairingSnapshot = {
  pairing_index: number;
  player_a: number;
  player_b: number;
  winner_player: number | null;
  living_a: number;
  living_b: number;
  ghost_opponent: boolean;
};

export type TraitBreakpoint = {
  min_units: number;
  modifiers: Array<{ stat: string; amount: number }>;
};

export type TraitDef = {
  id: string;
  name: string;
  breakpoints: TraitBreakpoint[];
};

export type UnitDef = {
  id: string;
  name: string;
  cost: number;
  traits: string[];
  ability_id?: string | null;
  art_url?: string | null;
  art?: {
    file: string;
    sha256: string;
    bytes: number;
    mime: string;
    width: number;
    height: number;
  } | null;
  sprite?: {
    file: string;
    sha256: string;
    bytes: number;
    mime: "image/png";
    width: number;
    height: number;
    scale: number;
    ground_anchor: { x: number; y: number };
  } | null;
  stats: Record<string, number>;
};

export type PluginBundle = {
  manifest: {
    id: string;
    name: string;
    version: string;
    api_version: string;
    description?: string;
  };
  units: UnitDef[];
  traits: TraitDef[];
  abilities: unknown[];
  modHash?: string;
};

export type ReplayCommand = {
  player_id: number;
  command: Record<string, unknown>;
};

export type ReplayDocument = {
  schema_version: number;
  match_mode?: "local" | "two_human" | "eight_player_local" | "eight_player_public";
  mod_hash: string;
  engine_version: string;
  api_version: string;
  seed: string;
  commands: ReplayCommand[];
  final_state_hash?: string;
  created_at?: string;
};

export const COST_COLORS: Record<number, { border: string; glow: string; label: string }> = {
  1: { border: "#9aa4b2", glow: "rgba(154,164,178,0.35)", label: "#cfd6e0" },
  2: { border: "#3ecf6e", glow: "rgba(62,207,110,0.4)", label: "#8dffb0" },
  3: { border: "#4b9fff", glow: "rgba(75,159,255,0.45)", label: "#9ecbff" },
  4: { border: "#c46bff", glow: "rgba(196,107,255,0.45)", label: "#e0b3ff" },
  5: { border: "#ffc34b", glow: "rgba(255,195,75,0.5)", label: "#ffe09a" },
};
