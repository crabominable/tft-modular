//! Match state machine: shop → combat → resolve, human + AI seats.

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

use crate::combat::{
    valid_spawn, CombatEvent, CombatResult, CombatState, CombatUnit, Side, BOARD_SIZE,
};
use crate::command::Command;
use crate::economy::{
    board_cap_for_level, board_cap_for_level_with_profile, interest, interest_with_profile,
    streak_bonus, streak_bonus_with_profile, PASSIVE_XP,
};
use crate::hash_state::StateHasher;
use crate::ids::UnitInstanceId;
use crate::plugin::{PluginData, UnitDef, ValidatedPlugin};
use crate::pool::UnitPool;
use crate::rng::{Rng, RngAlgorithm};
use crate::rules::ValidatedRuleProfile;
use crate::shop::{
    buy, buy_with_capacity, buy_xp, buy_xp_with_profile, copies_for_star,
    copies_for_star_with_profile, copies_to_upgrade_with_profile, refresh_shop,
    refresh_shop_with_profile, reroll, reroll_with_profile, sell, sell_with_profile, OwnedUnit,
    PlayerEconomy, ShopError, ShopState, BUY_XP_COST, MAX_STAR, REROLL_COST,
};
use crate::traits::{aggregate_board_traits, apply_active_traits};

/// Starting player HP (MVP).
pub const STARTING_HP: i32 = 20;
/// Base gold granted at the start of each shop phase after round 1.
pub const ROUND_INCOME_BASE: i32 = 5;
/// Flat component of player damage on combat loss.
pub const LOSS_DAMAGE_BASE: i32 = 2;
/// Additional damage for each surviving unit on the winning side.
pub const LOSS_DAMAGE_PER_SURVIVOR: i32 = 1;
/// Local board width (matches combat columns).
pub const LOCAL_BOARD_W: u8 = 4;
/// Local board depth (2 rows per side).
pub const LOCAL_BOARD_H: u8 = 2;
/// Seat count for the eight-player battle royale format.
pub const EIGHT_PLAYER_SEATS: usize = 8;

/// Match phase.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Shop,
    Combat,
    MatchEnd,
}

#[path = "checkpoint.rs"]
mod checkpoint;
pub use checkpoint::{CheckpointError, MatchCheckpoint, MAX_MATCH_CHECKPOINT_BYTES};

/// Observable events emitted by `Match::apply` (and internal AI resolution).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    PhaseChanged {
        phase: Phase,
    },
    UnitBought {
        player_id: u8,
        instance_id: u32,
        def_id: String,
        cost: u8,
    },
    UnitUpgraded {
        player_id: u8,
        instance_id: u32,
        def_id: String,
        star: u8,
    },
    UnitSold {
        player_id: u8,
        instance_id: u32,
    },
    UnitPlaced {
        player_id: u8,
        instance_id: u32,
        cell: (u8, u8),
    },
    Rerolled {
        player_id: u8,
    },
    BoughtExp {
        player_id: u8,
        level: u8,
        xp: u32,
    },
    ShopEnded {
        player_id: u8,
    },
    ShopLocked {
        player_id: u8,
    },
    ShopUnlocked {
        player_id: u8,
    },
    StreakUpdated {
        player_id: u8,
        win_streak: u16,
        loss_streak: u16,
    },
    /// One deterministic combat effect, wrapped with the match phase for UI consumers.
    CombatEvent {
        phase: Phase,
        event: CombatEvent,
    },
    CombatResolved {
        winner_player: Option<u8>,
        living_a: u8,
        living_b: u8,
    },
    /// One scheduled result in a multi-combat round.
    CombatPairingResolved {
        pairing_index: u8,
        player_a: u8,
        player_b: u8,
        winner_player: Option<u8>,
        living_a: u8,
        living_b: u8,
        ghost_opponent: bool,
    },
    PlayerDamaged {
        player_id: u8,
        amount: i32,
        hp_after: i32,
    },
    RoundAdvanced {
        round: u32,
    },
    MatchEnded {
        winner_player: Option<u8>,
    },
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum CoreError {
    #[error("wrong phase for command")]
    WrongPhase,
    #[error("invalid player id")]
    InvalidPlayer,
    #[error("match already over")]
    MatchOver,
    #[error("unit not found")]
    UnitNotFound,
    #[error("invalid board cell")]
    InvalidCell,
    #[error("cell occupied")]
    CellOccupied,
    #[error("board is full")]
    BoardFull,
    #[error("shop error: {0}")]
    Shop(#[from] ShopError),
}

/// Unit on a player's board (local half-grid cell).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardUnit {
    pub instance_id: u32,
    pub def_id: String,
    pub cost: u8,
    #[serde(default = "default_star")]
    pub star: u8,
    /// Local cell `(x, y)` with `x < 4`, `y < 2`. `y=0` is the front row.
    pub cell: (u8, u8),
}

/// The result of the most recently resolved combat, retained while the match
/// advances into the next shop phase so clients can present the correct
/// round outcome.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CombatResultSnapshot {
    pub winner_player: Option<u8>,
    /// Results in schedule order for battle royale rounds. Empty for 1v1.
    #[serde(default)]
    pub pairings: Vec<CombatPairingSnapshot>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CombatPairingSnapshot {
    pub pairing_index: u8,
    pub player_a: u8,
    pub player_b: u8,
    pub winner_player: Option<u8>,
    pub living_a: u8,
    pub living_b: u8,
    pub ghost_opponent: bool,
}

/// Serializable player view for wasm / UI.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlayerSnapshot {
    pub player_id: u8,
    pub hp: i32,
    pub gold: i32,
    pub xp: u32,
    pub level: u8,
    pub shop_ready: bool,
    #[serde(default)]
    pub is_shop_locked: bool,
    #[serde(default)]
    pub win_streak: u16,
    #[serde(default)]
    pub loss_streak: u16,
    pub shop: Vec<Option<ShopOfferSnap>>,
    pub bench: Vec<OwnedUnitSnap>,
    pub board: Vec<BoardUnit>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShopOfferSnap {
    pub def_id: String,
    pub cost: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OwnedUnitSnap {
    pub instance_id: u32,
    pub def_id: String,
    pub cost: u8,
    #[serde(default = "default_star")]
    pub star: u8,
}

fn default_star() -> u8 {
    1
}

fn scale_star_stat(value: i32, star: u8) -> i32 {
    let multiplier = match star {
        2 => 1_800i64,
        3 => 3_240i64,
        _ => 1_000i64,
    };
    (i64::from(value) * multiplier / 1_000).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

fn apply_star_scaling(unit: &mut CombatUnit, star: u8) {
    unit.base_max_hp = scale_star_stat(unit.base_max_hp, star).max(1);
    unit.max_hp = scale_star_stat(unit.max_hp, star).max(1);
    unit.hp = unit.max_hp;
    unit.base_atk = scale_star_stat(unit.base_atk, star).max(0);
    unit.atk = unit.base_atk;
}

fn serialize_state_hash<S>(value: &u64, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    serializer.serialize_str(&value.to_string())
}

fn deserialize_state_hash<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    match value {
        serde_json::Value::String(raw) => raw.parse::<u64>().map_err(serde::de::Error::custom),
        serde_json::Value::Number(number) => number
            .as_u64()
            .ok_or_else(|| serde::de::Error::custom("state_hash must be a non-negative integer")),
        _ => Err(serde::de::Error::custom(
            "state_hash must be a decimal string or non-negative integer",
        )),
    }
}

/// Full match snapshot (Task 9 bridge).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchSnapshot {
    pub phase: Phase,
    pub round: u32,
    pub players: Vec<PlayerSnapshot>,
    /// Upcoming circle pairings, present only in eight-player matches.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scheduled_pairings: Vec<(u8, u8)>,
    #[serde(
        serialize_with = "serialize_state_hash",
        deserialize_with = "deserialize_state_hash"
    )]
    pub state_hash: u64,
    pub winner_player: Option<u8>,
    /// Most recent combat's ordered effect stream, retained after resolution.
    #[serde(default)]
    pub combat_events: Vec<CombatEvent>,
    /// Most recent combat result, retained after the engine advances phases.
    #[serde(default)]
    pub last_combat_result: Option<CombatResultSnapshot>,
    /// Present for matches created with an explicit rule profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_profile_id: Option<String>,
    /// Canonical digest for the explicit rule profile, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_profile_digest: Option<String>,
}

#[derive(Clone, Debug)]
struct PlayerSeat {
    economy: PlayerEconomy,
    shop: ShopState,
    board: Vec<BoardUnit>,
    hp: i32,
    shop_ready: bool,
    win_streak: u16,
    loss_streak: u16,
}

/// Kind of controller allowed to issue commands for a match seat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SeatKind {
    Human,
    Ai,
}

/// Seat policy for the current two-seat 1v1 match model.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MatchConfig {
    pub seats: [SeatKind; 2],
}

impl MatchConfig {
    pub const fn local() -> Self {
        Self {
            seats: [SeatKind::Human, SeatKind::Ai],
        }
    }

    pub const fn two_player() -> Self {
        Self {
            seats: [SeatKind::Human, SeatKind::Human],
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MatchFormat {
    Duel,
    EightPlayer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StateHashVersion {
    LegacyV1,
    CurrentV2,
}

/// Full match simulation with an explicit controller policy for each seat.
#[derive(Clone)]
pub struct Match {
    plugin: PluginData,
    unit_index: BTreeMap<String, UnitDef>,
    rng: Rng,
    state_hash_version: StateHashVersion,
    seed: u64,
    phase: Phase,
    round: u32,
    pool: UnitPool,
    players: Vec<PlayerSeat>,
    seat_kinds: Vec<SeatKind>,
    format: MatchFormat,
    winner_player: Option<u8>,
    last_combat_events: Vec<CombatEvent>,
    last_combat_result: Option<CombatResultSnapshot>,
    mod_hash: [u8; 32],
    rule_profile_id: Option<String>,
    rule_profile_digest: Option<String>,
    rule_profile: Option<ValidatedRuleProfile>,
}

impl Match {
    pub fn new(plugin: ValidatedPlugin, seed: u64) -> Self {
        Self::with_config(plugin, seed, MatchConfig::local())
    }

    pub fn with_config(plugin: ValidatedPlugin, seed: u64, config: MatchConfig) -> Self {
        Self::with_compatibility(
            plugin,
            seed,
            config,
            None,
            RngAlgorithm::RejectionV2,
            StateHashVersion::CurrentV2,
        )
    }

    pub(crate) fn with_compatibility(
        plugin: ValidatedPlugin,
        seed: u64,
        config: MatchConfig,
        profile: Option<&ValidatedRuleProfile>,
        rng_algorithm: RngAlgorithm,
        state_hash_version: StateHashVersion,
    ) -> Self {
        Self::with_seats(
            plugin,
            seed,
            config.seats.to_vec(),
            MatchFormat::Duel,
            profile,
            rng_algorithm,
            state_hash_version,
        )
    }

    /// Construct a match whose state hash is bound to an explicit validated rule profile.
    pub fn with_config_and_rule_profile(
        plugin: ValidatedPlugin,
        seed: u64,
        config: MatchConfig,
        profile: &ValidatedRuleProfile,
    ) -> Self {
        Self::with_compatibility(
            plugin,
            seed,
            config,
            Some(profile),
            RngAlgorithm::RejectionV2,
            StateHashVersion::CurrentV2,
        )
    }

    /// Create an eight-seat local match with one human and seven deterministic AIs.
    pub fn new_eight_player(plugin: ValidatedPlugin, seed: u64) -> Self {
        Self::new_eight_player_with_seats(
            plugin,
            seed,
            [
                SeatKind::Human,
                SeatKind::Ai,
                SeatKind::Ai,
                SeatKind::Ai,
                SeatKind::Ai,
                SeatKind::Ai,
                SeatKind::Ai,
                SeatKind::Ai,
            ],
        )
    }

    /// Create an eight-seat match with an explicit controller for each seat.
    pub fn new_eight_player_with_seats(
        plugin: ValidatedPlugin,
        seed: u64,
        seats: [SeatKind; EIGHT_PLAYER_SEATS],
    ) -> Self {
        Self::new_eight_player_with_compatibility(
            plugin,
            seed,
            seats,
            None,
            RngAlgorithm::RejectionV2,
            StateHashVersion::CurrentV2,
        )
    }

    pub(crate) fn new_eight_player_with_compatibility(
        plugin: ValidatedPlugin,
        seed: u64,
        seats: [SeatKind; EIGHT_PLAYER_SEATS],
        profile: Option<&ValidatedRuleProfile>,
        rng_algorithm: RngAlgorithm,
        state_hash_version: StateHashVersion,
    ) -> Self {
        Self::with_seats(
            plugin,
            seed,
            seats.to_vec(),
            MatchFormat::EightPlayer,
            profile,
            rng_algorithm,
            state_hash_version,
        )
    }

    /// Construct an eight-seat match bound to an explicit validated rule profile.
    pub fn new_eight_player_with_seats_and_rule_profile(
        plugin: ValidatedPlugin,
        seed: u64,
        seats: [SeatKind; EIGHT_PLAYER_SEATS],
        profile: &ValidatedRuleProfile,
    ) -> Self {
        Self::new_eight_player_with_compatibility(
            plugin,
            seed,
            seats,
            Some(profile),
            RngAlgorithm::RejectionV2,
            StateHashVersion::CurrentV2,
        )
    }

    fn with_seats(
        plugin: ValidatedPlugin,
        seed: u64,
        seat_kinds: Vec<SeatKind>,
        format: MatchFormat,
        profile: Option<&ValidatedRuleProfile>,
        rng_algorithm: RngAlgorithm,
        state_hash_version: StateHashVersion,
    ) -> Self {
        let mod_hash = plugin.mod_hash();
        let plugin = plugin.into_data();
        let mut unit_index = BTreeMap::new();
        for u in &plugin.units {
            unit_index.insert(u.id.as_str().to_string(), u.clone());
        }
        let pool = profile
            .map(|profile| UnitPool::new_with_profile(&plugin, profile.profile()))
            .unwrap_or_else(|| UnitPool::new(&plugin));
        let mut m = Self {
            plugin,
            unit_index,
            rng: Rng::with_algorithm(seed, rng_algorithm),
            state_hash_version,
            seed,
            phase: Phase::Shop,
            round: 1,
            pool,
            players: (0..seat_kinds.len())
                .map(|_| {
                    let rules = profile.map(ValidatedRuleProfile::profile);
                    PlayerSeat {
                        economy: rules
                            .map(PlayerEconomy::new_with_profile)
                            .unwrap_or_else(PlayerEconomy::new),
                        shop: rules
                            .map(|profile| {
                                ShopState::empty_with_size(usize::from(profile.shop_size))
                            })
                            .unwrap_or_else(ShopState::empty),
                        board: Vec::new(),
                        hp: rules
                            .and_then(|profile| i32::try_from(profile.starting_hp).ok())
                            .unwrap_or(STARTING_HP),
                        shop_ready: false,
                        win_streak: 0,
                        loss_streak: 0,
                    }
                })
                .collect(),
            seat_kinds,
            format,
            winner_player: None,
            last_combat_events: Vec::new(),
            last_combat_result: None,
            mod_hash,
            rule_profile_id: profile.map(|profile| profile.profile().id.clone()),
            rule_profile_digest: profile.map(ValidatedRuleProfile::canonical_digest),
            rule_profile: profile.cloned(),
        };
        m.open_shop_phase(false);
        m
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn round(&self) -> u32 {
        self.round
    }

    pub fn seed(&self) -> u64 {
        self.seed
    }

    pub fn winner(&self) -> Option<u8> {
        self.winner_player
    }

    pub fn player_hp(&self, player_id: u8) -> Option<i32> {
        self.players.get(player_id as usize).map(|p| p.hp)
    }

    /// Apply a command from a seat configured as human.
    pub fn apply(&mut self, player_id: u8, cmd: Command) -> Result<Vec<Event>, CoreError> {
        if self.phase == Phase::MatchEnd {
            return Err(CoreError::MatchOver);
        }
        let player = usize::from(player_id);
        if player >= self.players.len() || self.seat_kinds[player] != SeatKind::Human {
            return Err(CoreError::InvalidPlayer);
        }
        if self.phase != Phase::Shop {
            return Err(CoreError::WrongPhase);
        }
        if self.players[player].shop_ready {
            return Err(CoreError::WrongPhase);
        }

        let mut events = Vec::new();
        match cmd {
            Command::BuyUnit { shop_index } => {
                let (id, def_id) = {
                    let seat = &mut self.players[player];
                    let id = if let Some(profile) = self.rule_profile.as_ref() {
                        buy_with_capacity(
                            &mut seat.economy,
                            &mut seat.shop,
                            shop_index as usize,
                            usize::from(profile.profile().bench_capacity),
                        )?
                    } else {
                        buy(&mut seat.economy, &mut seat.shop, shop_index as usize)?
                    };
                    let unit = seat
                        .economy
                        .bench
                        .iter()
                        .find(|u| u.instance_id == id)
                        .expect("just bought");
                    (id, unit.def_id.as_str().to_string())
                };
                let cost = self.players[player]
                    .economy
                    .bench
                    .iter()
                    .find(|u| u.instance_id == id)
                    .expect("just bought")
                    .cost;
                events.push(Event::UnitBought {
                    player_id,
                    instance_id: id.0,
                    def_id: def_id.clone(),
                    cost,
                });
                self.resolve_unit_upgrades(player_id, &def_id, &mut events);
            }
            Command::SellUnit { unit_instance_id } => {
                self.sell_unit(player_id, UnitInstanceId(unit_instance_id))?;
                events.push(Event::UnitSold {
                    player_id,
                    instance_id: unit_instance_id,
                });
            }
            Command::Reroll => {
                let seat = &mut self.players[player];
                if let Some(profile) = self.rule_profile.as_ref() {
                    reroll_with_profile(
                        &mut seat.economy,
                        &mut seat.shop,
                        &mut self.pool,
                        &mut self.rng,
                        profile.profile(),
                    )?;
                } else {
                    reroll(
                        &mut seat.economy,
                        &mut seat.shop,
                        &mut self.pool,
                        &mut self.rng,
                    )?;
                }
                events.push(Event::Rerolled { player_id });
            }
            Command::BuyExp => {
                if let Some(profile) = self.rule_profile.as_ref() {
                    buy_xp_with_profile(&mut self.players[player].economy, profile.profile())?;
                } else {
                    buy_xp(&mut self.players[player].economy)?;
                }
                events.push(Event::BoughtExp {
                    player_id,
                    level: self.players[player].economy.level,
                    xp: self.players[player].economy.xp,
                });
            }
            Command::PlaceUnit {
                unit_instance_id,
                cell,
            } => {
                self.place_unit(player_id, UnitInstanceId(unit_instance_id), cell)?;
                events.push(Event::UnitPlaced {
                    player_id,
                    instance_id: unit_instance_id,
                    cell,
                });
            }
            Command::EndShopPhase => {
                self.players[player].shop_ready = true;
                events.push(Event::ShopEnded { player_id });
                for ai in 0..self.players.len() {
                    if self.seat_kinds[ai] == SeatKind::Ai && !self.players[ai].shop_ready {
                        self.run_ai_shop(ai, &mut events);
                    }
                }
                if self.players.iter().all(|seat| seat.shop_ready) {
                    self.resolve_combat_and_advance(&mut events)?;
                }
            }
            Command::LockShop => {
                self.players[player].shop.is_locked = true;
                events.push(Event::ShopLocked { player_id });
            }
            Command::UnlockShop => {
                self.players[player].shop.is_locked = false;
                events.push(Event::ShopUnlocked { player_id });
            }
        }
        Ok(events)
    }

    pub fn state_hash(&self) -> u64 {
        match self.state_hash_version {
            StateHashVersion::LegacyV1 => self.legacy_state_hash(),
            StateHashVersion::CurrentV2 => self.current_state_hash(),
        }
    }

    pub fn rule_profile_metadata(&self) -> Option<(&str, &str)> {
        match (&self.rule_profile_id, &self.rule_profile_digest) {
            (Some(profile_id), Some(profile_digest)) => Some((profile_id, profile_digest)),
            _ => None,
        }
    }

    fn legacy_state_hash(&self) -> u64 {
        let mut h = StateHasher::new();
        h.write_u8(match self.phase {
            Phase::Shop => 1,
            Phase::Combat => 2,
            Phase::MatchEnd => 3,
        });
        h.write_u32(self.round);
        h.write_u8(self.winner_player.unwrap_or(255));
        for (pi, p) in self.players.iter().enumerate() {
            h.write_u8(pi as u8);
            h.write_i32(p.hp);
            h.write_i32(p.economy.gold);
            h.write_u32(p.economy.xp);
            h.write_u8(p.economy.level);
            h.write_u8(if p.shop_ready { 1 } else { 0 });
            for slot in &p.shop.slots {
                match slot {
                    Some(offer) => {
                        h.write_u8(1);
                        h.write_str(offer.def_id.as_str());
                        h.write_u8(offer.cost);
                    }
                    None => h.write_u8(0),
                }
            }
            let mut bench: Vec<&OwnedUnit> = p.economy.bench.iter().collect();
            bench.sort_by_key(|unit| unit.instance_id.0);
            h.write_u32(bench.len() as u32);
            for unit in bench {
                h.write_u32(unit.instance_id.0);
                h.write_str(unit.def_id.as_str());
                h.write_u8(unit.cost);
                h.write_u8(unit.star);
            }
            let mut board = p.board.clone();
            board.sort_by_key(|unit| (unit.cell.1, unit.cell.0, unit.instance_id));
            h.write_u32(board.len() as u32);
            for unit in board {
                h.write_u32(unit.instance_id);
                h.write_str(&unit.def_id);
                h.write_u8(unit.cost);
                h.write_u8(unit.star);
                h.write_u8(unit.cell.0);
                h.write_u8(unit.cell.1);
            }
        }
        for (id, _) in &self.unit_index {
            h.write_str(id);
            h.write_u32(u32::from(self.pool.remaining(id)));
        }
        h.finish()
    }

    fn current_state_hash(&self) -> u64 {
        let mut h = StateHasher::new();
        if let Some(digest) = &self.rule_profile_digest {
            h.write_bytes(b"ABU_RULE_PROFILE_STATE\0");
            h.write_str(digest);
        }
        if self.format == MatchFormat::EightPlayer {
            // The seed changes future pairings and combat outcomes. Keep the
            // legacy duel hash byte-for-byte stable while binding eight-seat
            // states to those future deterministic inputs.
            h.write_u8(EIGHT_PLAYER_SEATS as u8);
            h.write_u64(self.seed);
            for kind in &self.seat_kinds {
                h.write_u8(match kind {
                    SeatKind::Human => 1,
                    SeatKind::Ai => 2,
                });
            }
        }
        h.write_u8(match self.phase {
            Phase::Shop => 1,
            Phase::Combat => 2,
            Phase::MatchEnd => 3,
        });
        h.write_u32(self.round);
        h.write_u8(self.winner_player.unwrap_or(255));
        for (pi, p) in self.players.iter().enumerate() {
            h.write_u8(pi as u8);
            h.write_i32(p.hp);
            h.write_i32(p.economy.gold);
            h.write_u32(p.economy.xp);
            h.write_u8(p.economy.level);
            // The allocator is not directly rendered, but it affects every
            // future buy command. Include it so two states that look alike
            // today cannot diverge under the same replay tomorrow.
            h.write_u32(p.economy.next_instance_id());
            h.write_u8(if p.shop_ready { 1 } else { 0 });
            h.write_u8(if p.shop.is_locked { 1 } else { 0 });
            h.write_u32(u32::from(p.win_streak));
            h.write_u32(u32::from(p.loss_streak));
            // Shop slots left-to-right.
            for slot in &p.shop.slots {
                match slot {
                    Some(o) => {
                        h.write_u8(1);
                        h.write_str(o.def_id.as_str());
                        h.write_u8(o.cost);
                    }
                    None => h.write_u8(0),
                }
            }
            // Bench ordered by instance id for stability.
            let mut bench: Vec<&OwnedUnit> = p.economy.bench.iter().collect();
            bench.sort_by_key(|u| u.instance_id.0);
            h.write_u32(bench.len() as u32);
            for u in bench {
                h.write_u32(u.instance_id.0);
                h.write_str(u.def_id.as_str());
                h.write_u8(u.cost);
                h.write_u8(u.star);
            }
            // Board sorted by cell then id.
            let mut board = p.board.clone();
            board.sort_by_key(|b| (b.cell.1, b.cell.0, b.instance_id));
            h.write_u32(board.len() as u32);
            for b in board {
                h.write_u32(b.instance_id);
                h.write_str(&b.def_id);
                h.write_u8(b.cost);
                h.write_u8(b.star);
                h.write_u8(b.cell.0);
                h.write_u8(b.cell.1);
            }
        }
        // Pool remaining counts in sorted def-id order (via unit_index keys).
        for (id, _) in &self.unit_index {
            h.write_str(id);
            h.write_u32(u32::from(self.pool.remaining(id)));
        }
        h.finish()
    }

    pub fn snapshot(&self) -> MatchSnapshot {
        MatchSnapshot {
            phase: self.phase,
            round: self.round,
            players: self
                .players
                .iter()
                .enumerate()
                .map(|(i, _)| self.player_snapshot(i as u8))
                .collect(),
            scheduled_pairings: if self.format == MatchFormat::EightPlayer {
                round_robin_eight_player_pairings(self.seed, self.round).to_vec()
            } else {
                Vec::new()
            },
            state_hash: self.state_hash(),
            winner_player: self.winner_player,
            combat_events: self.last_combat_events.clone(),
            last_combat_result: self.last_combat_result.clone(),
            rule_profile_id: self.rule_profile_id.clone(),
            rule_profile_digest: self.rule_profile_digest.clone(),
        }
    }

    /// Ordered effects from the most recently resolved combat.
    pub fn combat_events(&self) -> &[CombatEvent] {
        &self.last_combat_events
    }

    fn player_snapshot(&self, player_id: u8) -> PlayerSnapshot {
        let p = &self.players[player_id as usize];
        PlayerSnapshot {
            player_id,
            hp: p.hp,
            gold: p.economy.gold,
            xp: p.economy.xp,
            level: p.economy.level,
            shop_ready: p.shop_ready,
            is_shop_locked: p.shop.is_locked,
            win_streak: p.win_streak,
            loss_streak: p.loss_streak,
            shop: p
                .shop
                .slots
                .iter()
                .map(|s| {
                    s.as_ref().map(|o| ShopOfferSnap {
                        def_id: o.def_id.as_str().to_string(),
                        cost: o.cost,
                    })
                })
                .collect(),
            bench: p
                .economy
                .bench
                .iter()
                .map(|u| OwnedUnitSnap {
                    instance_id: u.instance_id.0,
                    def_id: u.def_id.as_str().to_string(),
                    cost: u.cost,
                    star: u.star,
                })
                .collect(),
            board: p.board.clone(),
        }
    }

    fn open_shop_phase(&mut self, grant_income: bool) {
        self.phase = Phase::Shop;
        let profile = self
            .rule_profile
            .as_ref()
            .map(ValidatedRuleProfile::profile);
        for p in &mut self.players {
            p.shop_ready = p.hp <= 0;
            if grant_income {
                if p.hp <= 0 {
                    continue;
                }
                let streak = p.win_streak.max(p.loss_streak);
                let bonus = if let Some(profile) = profile {
                    i32::try_from(profile.round_income_base)
                        .unwrap_or(i32::MAX)
                        .saturating_add(interest_with_profile(p.economy.gold, profile))
                        .saturating_add(streak_bonus_with_profile(streak, profile))
                } else {
                    ROUND_INCOME_BASE + interest(p.economy.gold) + streak_bonus(streak)
                };
                p.economy.gold = p.economy.gold.saturating_add(bonus);
                if p.hp > 0 {
                    if let Some(profile) = profile {
                        p.economy.grant_xp_with_profile(profile.passive_xp, profile);
                    } else {
                        p.economy.grant_xp(PASSIVE_XP);
                    }
                }
            }
        }
        // Duel keeps its original player-0-then-1 order. Eight-player shops
        // rotate their deterministic refresh order once each round.
        let count = self.players.len();
        let offset = if self.format == MatchFormat::EightPlayer && count > 0 {
            self.round.saturating_sub(1) as usize % count
        } else {
            0
        };
        for step in 0..count {
            let i = (step + offset) % count;
            if self.players[i].hp > 0 && !self.players[i].shop.is_locked {
                let seat = &mut self.players[i];
                let level = seat.economy.level;
                if let Some(profile) = profile {
                    refresh_shop_with_profile(
                        &mut seat.shop,
                        &mut self.pool,
                        &mut self.rng,
                        level,
                        profile,
                    );
                } else {
                    refresh_shop(&mut seat.shop, &mut self.pool, &mut self.rng, level);
                }
            }
        }
        // AI seats play immediately so they are ready when human seats end.
        let mut discard = Vec::new();
        for ai in 0..self.players.len() {
            if self.seat_kinds[ai] == SeatKind::Ai {
                self.run_ai_shop(ai, &mut discard);
            }
        }
    }

    fn run_ai_shop(&mut self, ai: usize, events: &mut Vec<Event>) {
        if self.players[ai].shop_ready {
            return;
        }

        // 1. Reroll at most once if nothing affordable.
        let reroll_cost = self
            .rule_profile
            .as_ref()
            .map(|profile| i32::try_from(profile.profile().reroll_cost).unwrap_or(i32::MAX))
            .unwrap_or(REROLL_COST);
        if !self.ai_has_affordable_unit(ai) && self.players[ai].economy.gold >= reroll_cost {
            let seat = &mut self.players[ai];
            let rerolled = if let Some(profile) = self.rule_profile.as_ref() {
                reroll_with_profile(
                    &mut seat.economy,
                    &mut seat.shop,
                    &mut self.pool,
                    &mut self.rng,
                    profile.profile(),
                )
                .is_ok()
            } else {
                reroll(
                    &mut seat.economy,
                    &mut seat.shop,
                    &mut self.pool,
                    &mut self.rng,
                )
                .is_ok()
            };
            if rerolled {
                events.push(Event::Rerolled {
                    player_id: ai as u8,
                });
            }
        }

        // 2. Buy cheapest affordable slot left-to-right, repeatedly.
        loop {
            let Some(idx) = self.ai_cheapest_affordable_index(ai) else {
                break;
            };
            let bought = {
                let seat = &mut self.players[ai];
                if let Some(profile) = self.rule_profile.as_ref() {
                    buy_with_capacity(
                        &mut seat.economy,
                        &mut seat.shop,
                        idx,
                        usize::from(profile.profile().bench_capacity),
                    )
                } else {
                    buy(&mut seat.economy, &mut seat.shop, idx)
                }
            };
            match bought {
                Ok(id) => {
                    let unit = self.players[ai]
                        .economy
                        .bench
                        .iter()
                        .find(|u| u.instance_id == id)
                        .expect("just bought");
                    events.push(Event::UnitBought {
                        player_id: ai as u8,
                        instance_id: id.0,
                        def_id: unit.def_id.as_str().to_string(),
                        cost: unit.cost,
                    });
                    let def_id = unit.def_id.as_str().to_string();
                    self.resolve_unit_upgrades(ai as u8, &def_id, events);
                }
                Err(_) => break,
            }
        }

        // 3. Buy one level after securing units, up to the deterministic round target.
        let target_level = self.round.saturating_add(1).min(5) as u8;
        let buy_xp_cost = self
            .rule_profile
            .as_ref()
            .map(|profile| i32::try_from(profile.profile().buy_xp_cost).unwrap_or(i32::MAX))
            .unwrap_or(BUY_XP_COST);
        if self.players[ai].economy.level < target_level
            && self.players[ai].economy.gold >= buy_xp_cost
            && if let Some(profile) = self.rule_profile.as_ref() {
                buy_xp_with_profile(&mut self.players[ai].economy, profile.profile()).is_ok()
            } else {
                buy_xp(&mut self.players[ai].economy).is_ok()
            }
        {
            events.push(Event::BoughtExp {
                player_id: ai as u8,
                level: self.players[ai].economy.level,
                xp: self.players[ai].economy.xp,
            });
        }

        // 4. Place units on first empty cells row-major up to board cap.
        let cap = self
            .rule_profile
            .as_ref()
            .map(|profile| {
                board_cap_for_level_with_profile(self.players[ai].economy.level, profile.profile())
            })
            .unwrap_or_else(|| board_cap_for_level(self.players[ai].economy.level))
            as usize;
        while self.players[ai].board.len() < cap {
            let Some(unit) = self.players[ai].economy.bench.first().cloned() else {
                break;
            };
            let Some(cell) = self.first_empty_cell(ai) else {
                break;
            };
            // Remove from bench then place.
            self.players[ai]
                .economy
                .bench
                .retain(|u| u.instance_id != unit.instance_id);
            self.players[ai].board.push(BoardUnit {
                instance_id: unit.instance_id.0,
                def_id: unit.def_id.as_str().to_string(),
                cost: unit.cost,
                star: unit.star,
                cell,
            });
            events.push(Event::UnitPlaced {
                player_id: ai as u8,
                instance_id: unit.instance_id.0,
                cell,
            });
        }

        // 5. Auto end shop.
        self.players[ai].shop_ready = true;
        events.push(Event::ShopEnded {
            player_id: ai as u8,
        });
    }

    fn resolve_unit_upgrades(&mut self, player_id: u8, def_id: &str, events: &mut Vec<Event>) {
        let profile = self
            .rule_profile
            .as_ref()
            .map(ValidatedRuleProfile::profile);
        let max_star = profile.map(|profile| profile.max_star).unwrap_or(MAX_STAR);
        let player = &mut self.players[player_id as usize];
        loop {
            let mut merged = false;
            for star in 1..max_star {
                let copies_needed = profile
                    .map(|profile| copies_to_upgrade_with_profile(star, profile))
                    .unwrap_or(3);
                // Prefer a board copy as survivor so an automatic merge never
                // unexpectedly removes a deployed unit from the formation.
                let mut candidates: Vec<(u8, u32)> = player
                    .board
                    .iter()
                    .filter(|unit| unit.def_id == def_id && unit.star == star)
                    .map(|unit| (0, unit.instance_id))
                    .chain(
                        player
                            .economy
                            .bench
                            .iter()
                            .filter(|unit| unit.def_id.as_str() == def_id && unit.star == star)
                            .map(|unit| (1, unit.instance_id.0)),
                    )
                    .collect();
                candidates.sort_unstable();
                if candidates.len() < copies_needed {
                    continue;
                }

                let selected = &candidates[..copies_needed];
                let survivor = selected[0];
                let consumed: Vec<u32> = selected.iter().skip(1).map(|unit| unit.1).collect();
                player
                    .board
                    .retain(|unit| !consumed.contains(&unit.instance_id));
                player
                    .economy
                    .bench
                    .retain(|unit| !consumed.contains(&unit.instance_id.0));

                if survivor.0 == 0 {
                    if let Some(unit) = player
                        .board
                        .iter_mut()
                        .find(|unit| unit.instance_id == survivor.1)
                    {
                        unit.star = star + 1;
                    }
                } else if let Some(unit) = player
                    .economy
                    .bench
                    .iter_mut()
                    .find(|unit| unit.instance_id.0 == survivor.1)
                {
                    unit.star = star + 1;
                }

                events.push(Event::UnitUpgraded {
                    player_id,
                    instance_id: survivor.1,
                    def_id: def_id.to_string(),
                    star: star + 1,
                });
                merged = true;
                break;
            }
            if !merged {
                break;
            }
        }
    }

    fn ai_has_affordable_unit(&self, ai: usize) -> bool {
        let gold = self.players[ai].economy.gold;
        self.players[ai]
            .shop
            .slots
            .iter()
            .any(|s| s.as_ref().is_some_and(|o| gold >= o.cost as i32))
    }

    fn ai_cheapest_affordable_index(&self, ai: usize) -> Option<usize> {
        let gold = self.players[ai].economy.gold;
        let mut best: Option<(u8, usize)> = None;
        for (i, slot) in self.players[ai].shop.slots.iter().enumerate() {
            if let Some(o) = slot {
                if gold >= o.cost as i32 {
                    match best {
                        None => best = Some((o.cost, i)),
                        Some((c, _)) if o.cost < c => best = Some((o.cost, i)),
                        Some((c, bi)) if o.cost == c && i < bi => best = Some((o.cost, i)),
                        _ => {}
                    }
                }
            }
        }
        best.map(|(_, i)| i)
    }

    fn first_empty_cell(&self, player: usize) -> Option<(u8, u8)> {
        for y in 0..LOCAL_BOARD_H {
            for x in 0..LOCAL_BOARD_W {
                let occupied = self.players[player].board.iter().any(|b| b.cell == (x, y));
                if !occupied {
                    return Some((x, y));
                }
            }
        }
        None
    }

    fn sell_unit(&mut self, player: u8, id: UnitInstanceId) -> Result<(), CoreError> {
        let p = player as usize;
        let profile = self
            .rule_profile
            .as_ref()
            .map(ValidatedRuleProfile::profile);
        // Bench first.
        if self.players[p]
            .economy
            .bench
            .iter()
            .any(|u| u.instance_id == id)
        {
            if let Some(profile) = profile {
                sell_with_profile(&mut self.players[p].economy, &mut self.pool, id, profile)?;
            } else {
                sell(&mut self.players[p].economy, &mut self.pool, id)?;
            }
            return Ok(());
        }
        // Board.
        let pos = self.players[p]
            .board
            .iter()
            .position(|b| b.instance_id == id.0)
            .ok_or(CoreError::UnitNotFound)?;
        let unit = self.players[p].board.remove(pos);
        let copies = profile
            .map(|profile| copies_for_star_with_profile(unit.star, profile))
            .unwrap_or_else(|| copies_for_star(unit.star));
        self.players[p].economy.gold = self.players[p]
            .economy
            .gold
            .saturating_add(i32::from(unit.cost) * i32::from(copies));
        for _ in 0..copies {
            self.pool.return_unit(&unit.def_id);
        }
        Ok(())
    }

    fn place_unit(
        &mut self,
        player: u8,
        id: UnitInstanceId,
        cell: (u8, u8),
    ) -> Result<(), CoreError> {
        let p = player as usize;
        if cell.0 >= LOCAL_BOARD_W || cell.1 >= LOCAL_BOARD_H {
            return Err(CoreError::InvalidCell);
        }

        // Already on board? Move.
        if let Some(idx) = self.players[p]
            .board
            .iter()
            .position(|b| b.instance_id == id.0)
        {
            if self.players[p]
                .board
                .iter()
                .any(|b| b.cell == cell && b.instance_id != id.0)
            {
                return Err(CoreError::CellOccupied);
            }
            self.players[p].board[idx].cell = cell;
            return Ok(());
        }

        // From bench.
        let bench_pos = self.players[p]
            .economy
            .bench
            .iter()
            .position(|u| u.instance_id == id)
            .ok_or(CoreError::UnitNotFound)?;

        if self.players[p].board.iter().any(|b| b.cell == cell) {
            return Err(CoreError::CellOccupied);
        }

        let cap = self
            .rule_profile
            .as_ref()
            .map(|profile| {
                board_cap_for_level_with_profile(self.players[p].economy.level, profile.profile())
            })
            .unwrap_or_else(|| board_cap_for_level(self.players[p].economy.level))
            as usize;
        if self.players[p].board.len() >= cap {
            return Err(CoreError::BoardFull);
        }

        let unit = self.players[p].economy.bench.remove(bench_pos);
        self.players[p].board.push(BoardUnit {
            instance_id: unit.instance_id.0,
            def_id: unit.def_id.as_str().to_string(),
            cost: unit.cost,
            star: unit.star,
            cell,
        });
        Ok(())
    }

    fn resolve_combat_and_advance(&mut self, events: &mut Vec<Event>) -> Result<(), CoreError> {
        if self.format == MatchFormat::EightPlayer {
            return self.resolve_eight_player_round(events);
        }
        self.phase = Phase::Combat;
        events.push(Event::PhaseChanged {
            phase: Phase::Combat,
        });

        let combat_seed = self
            .seed
            .wrapping_add(u64::from(self.round).wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut combat = CombatState::new(self.plugin.abilities.clone(), combat_seed);

        // Side A = player 0, Side B = player 1.
        self.spawn_board_into_combat(0, Side::A, &mut combat);
        self.spawn_board_into_combat(1, Side::B, &mut combat);

        let result = combat.run_to_completion();
        self.last_combat_events = combat.events().to_vec();
        events.extend(
            self.last_combat_events
                .iter()
                .cloned()
                .map(|event| Event::CombatEvent {
                    phase: Phase::Combat,
                    event,
                }),
        );
        let living_a = combat.living_on(Side::A).count() as u8;
        let living_b = combat.living_on(Side::B).count() as u8;

        let winner_player = match result {
            CombatResult::Winner(Side::A) => Some(0u8),
            CombatResult::Winner(Side::B) => Some(1u8),
            CombatResult::Draw => None,
        };

        self.last_combat_result = Some(CombatResultSnapshot {
            winner_player,
            pairings: Vec::new(),
        });

        events.push(Event::CombatResolved {
            winner_player,
            living_a,
            living_b,
        });
        self.update_streaks(winner_player, events);

        // Apply damage to loser(s).
        match result {
            CombatResult::Winner(Side::A) => {
                let dmg = self.loss_damage(living_a);
                self.apply_damage(1, dmg, events);
            }
            CombatResult::Winner(Side::B) => {
                let dmg = self.loss_damage(living_b);
                self.apply_damage(0, dmg, events);
            }
            CombatResult::Draw => {}
        }

        // Match end if any HP ≤ 0.
        let p0_dead = self.players[0].hp <= 0;
        let p1_dead = self.players[1].hp <= 0;
        if p0_dead || p1_dead {
            self.phase = Phase::MatchEnd;
            self.winner_player = match (p0_dead, p1_dead) {
                (true, false) => Some(1),
                (false, true) => Some(0),
                (true, true) => None,
                (false, false) => None,
            };
            events.push(Event::PhaseChanged {
                phase: Phase::MatchEnd,
            });
            events.push(Event::MatchEnded {
                winner_player: self.winner_player,
            });
            return Ok(());
        }

        // Next shop.
        self.round = self.round.saturating_add(1);
        events.push(Event::RoundAdvanced { round: self.round });
        self.open_shop_phase(true);
        events.push(Event::PhaseChanged { phase: Phase::Shop });
        let has_living_human = self
            .players
            .iter()
            .zip(&self.seat_kinds)
            .any(|(player, kind)| *kind == SeatKind::Human && player.hp > 0);
        if !has_living_human && self.players.iter().all(|player| player.shop_ready) {
            // Local practice has no remaining person who can press Ready.
            // Continue the fully deterministic AI-only match so elimination
            // cannot strand it in a shop phase and replay execution agrees.
            self.resolve_eight_player_round(events)?;
        }
        Ok(())
    }

    fn resolve_eight_player_round(&mut self, events: &mut Vec<Event>) -> Result<(), CoreError> {
        self.phase = Phase::Combat;
        events.push(Event::PhaseChanged {
            phase: Phase::Combat,
        });
        self.last_combat_events.clear();

        let mut pairings = Vec::with_capacity(EIGHT_PLAYER_SEATS / 2);
        for (pairing_index, (player_a, player_b)) in
            round_robin_eight_player_pairings(self.seed, self.round)
                .into_iter()
                .enumerate()
        {
            let alive_a = self.players[player_a as usize].hp > 0;
            let alive_b = self.players[player_b as usize].hp > 0;
            if !alive_a && !alive_b {
                pairings.push(CombatPairingSnapshot {
                    pairing_index: pairing_index as u8,
                    player_a,
                    player_b,
                    winner_player: None,
                    living_a: 0,
                    living_b: 0,
                    ghost_opponent: true,
                });
                continue;
            }

            let ghost_opponent = !alive_a || !alive_b;
            let combat_seed = eight_player_combat_seed(self.seed, self.round, pairing_index as u8);
            let mut combat = CombatState::new(self.plugin.abilities.clone(), combat_seed);
            self.spawn_board_into_combat(player_a, Side::A, &mut combat);
            self.spawn_board_into_combat(player_b, Side::B, &mut combat);

            let result = combat.run_to_completion();
            let winner_player = match result {
                CombatResult::Winner(Side::A) => Some(player_a),
                CombatResult::Winner(Side::B) => Some(player_b),
                CombatResult::Draw => None,
            };
            let living_a = combat.living_on(Side::A).count() as u8;
            let living_b = combat.living_on(Side::B).count() as u8;
            let sequence_offset = self.last_combat_events.len() as u32;
            for mut combat_event in combat.events().iter().cloned() {
                combat_event.sequence = combat_event.sequence.saturating_add(sequence_offset);
                events.push(Event::CombatEvent {
                    phase: Phase::Combat,
                    event: combat_event.clone(),
                });
                self.last_combat_events.push(combat_event);
            }

            let pairing = CombatPairingSnapshot {
                pairing_index: pairing_index as u8,
                player_a,
                player_b,
                winner_player,
                living_a,
                living_b,
                ghost_opponent,
            };
            events.push(Event::CombatPairingResolved {
                pairing_index: pairing.pairing_index,
                player_a,
                player_b,
                winner_player,
                living_a,
                living_b,
                ghost_opponent,
            });

            if alive_a && alive_b {
                match winner_player {
                    Some(winner) if winner == player_a => {
                        self.update_player_streak(player_a, Some(true), events);
                        self.update_player_streak(player_b, Some(false), events);
                        self.apply_damage(player_b, self.loss_damage(living_a), events);
                    }
                    Some(winner) if winner == player_b => {
                        self.update_player_streak(player_a, Some(false), events);
                        self.update_player_streak(player_b, Some(true), events);
                        self.apply_damage(player_a, self.loss_damage(living_b), events);
                    }
                    _ => {
                        self.update_player_streak(player_a, None, events);
                        self.update_player_streak(player_b, None, events);
                    }
                }
            } else {
                let active_player = if alive_a { player_a } else { player_b };
                let outcome = match winner_player {
                    Some(winner) => Some(winner == active_player),
                    None => None,
                };
                self.update_player_streak(active_player, outcome, events);
            }
            pairings.push(pairing);
        }

        let surviving_players: Vec<u8> = self
            .players
            .iter()
            .enumerate()
            .filter_map(|(player, seat)| (seat.hp > 0).then_some(player as u8))
            .collect();
        if surviving_players.len() <= 1 {
            self.phase = Phase::MatchEnd;
            self.winner_player = surviving_players.first().copied();
            self.last_combat_result = Some(CombatResultSnapshot {
                winner_player: self.winner_player,
                pairings,
            });
            events.push(Event::PhaseChanged {
                phase: Phase::MatchEnd,
            });
            events.push(Event::MatchEnded {
                winner_player: self.winner_player,
            });
            return Ok(());
        }

        self.last_combat_result = Some(CombatResultSnapshot {
            winner_player: None,
            pairings,
        });
        self.round = self.round.saturating_add(1);
        events.push(Event::RoundAdvanced { round: self.round });
        self.open_shop_phase(true);
        events.push(Event::PhaseChanged { phase: Phase::Shop });
        Ok(())
    }

    fn apply_damage(&mut self, player: u8, amount: i32, events: &mut Vec<Event>) {
        let p = &mut self.players[player as usize];
        p.hp = p.hp.saturating_sub(amount);
        events.push(Event::PlayerDamaged {
            player_id: player,
            amount,
            hp_after: p.hp,
        });
    }

    fn loss_damage(&self, surviving_units: u8) -> i32 {
        let Some(profile) = self
            .rule_profile
            .as_ref()
            .map(ValidatedRuleProfile::profile)
        else {
            return LOSS_DAMAGE_BASE + LOSS_DAMAGE_PER_SURVIVOR * i32::from(surviving_units);
        };
        i32::try_from(profile.loss_damage_base)
            .unwrap_or(i32::MAX)
            .saturating_add(
                i32::try_from(profile.loss_damage_per_survivor)
                    .unwrap_or(i32::MAX)
                    .saturating_mul(i32::from(surviving_units)),
            )
    }

    fn update_streaks(&mut self, winner_player: Option<u8>, events: &mut Vec<Event>) {
        for (player, seat) in self.players.iter_mut().enumerate() {
            match winner_player {
                Some(winner) if winner as usize == player => {
                    seat.win_streak = seat.win_streak.saturating_add(1);
                    seat.loss_streak = 0;
                }
                Some(_) => {
                    seat.win_streak = 0;
                    seat.loss_streak = seat.loss_streak.saturating_add(1);
                }
                None => {
                    seat.win_streak = 0;
                    seat.loss_streak = 0;
                }
            }
            events.push(Event::StreakUpdated {
                player_id: player as u8,
                win_streak: seat.win_streak,
                loss_streak: seat.loss_streak,
            });
        }
    }

    fn update_player_streak(&mut self, player_id: u8, won: Option<bool>, events: &mut Vec<Event>) {
        let Some(seat) = self.players.get_mut(player_id as usize) else {
            return;
        };
        match won {
            Some(true) => {
                seat.win_streak = seat.win_streak.saturating_add(1);
                seat.loss_streak = 0;
            }
            Some(false) => {
                seat.win_streak = 0;
                seat.loss_streak = seat.loss_streak.saturating_add(1);
            }
            None => {
                seat.win_streak = 0;
                seat.loss_streak = 0;
            }
        }
        events.push(Event::StreakUpdated {
            player_id,
            win_streak: seat.win_streak,
            loss_streak: seat.loss_streak,
        });
    }

    fn spawn_board_into_combat(&self, player: u8, side: Side, combat: &mut CombatState) {
        self.spawn_board_into_combat_from(
            player,
            &self.players[player as usize].board,
            side,
            combat,
        );
    }

    fn spawn_board_into_combat_from(
        &self,
        player: u8,
        board: &[BoardUnit],
        side: Side,
        combat: &mut CombatState,
    ) {
        let active_traits = aggregate_board_traits(board, &self.plugin.units, &self.plugin.traits);
        for b in board {
            let Some(def) = self.unit_index.get(&b.def_id) else {
                continue;
            };
            let (x, y) = local_to_combat(side, b.cell);
            if !valid_spawn(side, x, y) {
                continue;
            }
            // Unique combat ids: high byte encodes player seat.
            let cid = UnitInstanceId(((player as u32) << 24) | b.instance_id);
            let mut combat_unit = CombatUnit::from_def(cid, side, def, x, y);
            apply_star_scaling(&mut combat_unit, b.star);
            apply_active_traits(&mut combat_unit, def, &active_traits);
            combat.add_unit(combat_unit);
        }
    }
}

/// Deterministic circle schedule for eight seats. Every seven-round cycle has
/// each seat face every other seat once; the match seed changes seat order and
/// each later cycle receives a new deterministic permutation.
pub fn round_robin_eight_player_pairings(seed: u64, round: u32) -> [(u8, u8); 4] {
    let zero_based_round = round.saturating_sub(1);
    let cycle = zero_based_round / 7;
    let day = (zero_based_round % 7) as usize;
    let mut seats = [0u8, 1, 2, 3, 4, 5, 6, 7];
    for index in (1..seats.len()).rev() {
        let random =
            mix_seed(seed ^ u64::from(cycle).wrapping_mul(0xD1B5_4A32_D192_ED03) ^ index as u64);
        let swap_index = (random % (index as u64 + 1)) as usize;
        seats.swap(index, swap_index);
    }
    seats[1..].rotate_right(day);
    [
        (seats[0], seats[7]),
        (seats[1], seats[6]),
        (seats[2], seats[5]),
        (seats[3], seats[4]),
    ]
}

fn eight_player_combat_seed(seed: u64, round: u32, pairing_index: u8) -> u64 {
    let zero_based_round = round.saturating_sub(1);
    let cycle = zero_based_round / 7;
    let round_in_cycle = zero_based_round % 7;
    mix_seed(
        seed ^ 0x4142_555F52554C45
            ^ u64::from(cycle).wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ u64::from(round_in_cycle).rotate_left(24)
            ^ u64::from(pairing_index).rotate_left(48),
    )
}

fn mix_seed(mut value: u64) -> u64 {
    value = value.wrapping_add(0x9E37_79B9_7F4A_7C15);
    value = (value ^ (value >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    value ^ (value >> 31)
}

/// Map local half-board cell to combat coordinates.
///
/// Local `(x, 0)` = front row facing the opponent.
/// - Side A (bottom): front y=2, back y=3
/// - Side B (top): front y=1, back y=0
pub fn local_to_combat(side: Side, cell: (u8, u8)) -> (i32, i32) {
    let x = cell.0 as i32;
    let y = match side {
        Side::A => 2 + cell.1 as i32,
        Side::B => 1 - cell.1 as i32,
    };
    debug_assert!(x >= 0 && x < BOARD_SIZE);
    (x, y)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ids::DefId;
    use crate::plugin::{Manifest, PluginData, UnitStats, ValidatedPlugin};

    fn plugin() -> ValidatedPlugin {
        ValidatedPlugin::from_data(PluginData {
            manifest: Manifest {
                id: "t".into(),
                name: "t".into(),
                version: "0.1.0".into(),
                api_version: "1.0.0".into(),
                description: None,
            },
            units: vec![UnitDef {
                id: DefId::new("u1"),
                name: "U1".into(),
                cost: 1,
                traits: vec![],
                ability_id: None,
                stats: UnitStats {
                    hp: 200,
                    atk: 40,
                    armor: 0,
                    mr: 0,
                    range: 1,
                    attack_speed_milli: 1000,
                },
            }],
            traits: vec![],
            abilities: vec![],
        })
        .expect("test plugin validates")
    }

    fn two_human_match() -> Match {
        Match::with_config(plugin(), 7, MatchConfig::two_player())
    }

    #[test]
    fn validated_rule_profile_drives_match_starting_state_and_shop_actions() {
        let mut profile = crate::rules::ABU_LEGACY_V1.profile().clone();
        profile.id = "custom-contract-test".into();
        profile.starting_gold = 12;
        profile.starting_hp = 31;
        profile.shop_size = 7;
        profile.copies_per_cost[1] = 12;
        profile.reroll_cost = 3;
        profile.buy_xp_cost = 5;
        profile.buy_xp_amount = 6;
        profile.xp_thresholds = vec![0, 6, 8, 14, 24, 40, 60, 84, 104];
        let profile = profile.validate().expect("custom profile validates");
        let expected_profile_digest = profile.canonical_digest();

        let mut game = Match::new_eight_player_with_seats_and_rule_profile(
            plugin(),
            42,
            [SeatKind::Human; EIGHT_PLAYER_SEATS],
            &profile,
        );

        assert_eq!(game.players[0].economy.gold, 12);
        assert_eq!(game.players[0].hp, 31);
        let snapshot = game.snapshot();
        assert_eq!(
            snapshot.rule_profile_id.as_deref(),
            Some("custom-contract-test")
        );
        assert_eq!(
            snapshot.rule_profile_digest.as_deref(),
            Some(expected_profile_digest.as_str())
        );
        assert_eq!(game.players[0].shop.slots.len(), 7);
        let total_offers = game
            .players
            .iter()
            .flat_map(|player| &player.shop.slots)
            .filter(|slot| slot.is_some())
            .count();
        assert_eq!(game.pool.remaining("u1") as usize + total_offers, 12);
        assert_eq!(
            game.players[0]
                .shop
                .slots
                .iter()
                .filter(|slot| slot.is_some())
                .count(),
            7
        );

        game.apply(0, Command::BuyExp).unwrap();
        assert_eq!(game.players[0].economy.gold, 7);
        assert_eq!(game.players[0].economy.xp, 6);
        assert_eq!(game.players[0].economy.level, 2);

        game.apply(0, Command::Reroll).unwrap();
        assert_eq!(game.players[0].economy.gold, 4);
        assert_eq!(game.players[0].shop.slots.len(), 7);
    }

    #[test]
    fn profiled_economy_uses_income_interest_streak_and_passive_xp_values() {
        let mut profile = crate::rules::ABU_LEGACY_V1.profile().clone();
        profile.id = "custom-income-test".into();
        profile.passive_xp = 3;
        profile.round_income_base = 7;
        profile.interest_gold_step = 4;
        profile.interest_cap = 3;
        profile.streak_bonus_by_length = vec![0, 0, 4, 4];
        let profile = profile.validate().expect("custom profile validates");
        let mut game =
            Match::with_config_and_rule_profile(plugin(), 31, MatchConfig::two_player(), &profile);
        game.players[0].economy.gold = 20;
        game.players[0].win_streak = 2;

        game.open_shop_phase(true);

        assert_eq!(game.players[0].economy.gold, 34);
        assert_eq!(game.players[1].economy.gold, 10);
        assert_eq!(game.players[0].economy.xp, 3);
        assert_eq!(game.players[1].economy.xp, 3);
    }

    #[test]
    fn legacy_snapshots_omit_rule_profile_identity() {
        let snapshot = two_human_match().snapshot();
        let encoded = serde_json::to_value(snapshot).expect("snapshot serializes");

        assert!(encoded.get("rule_profile_id").is_none());
        assert!(encoded.get("rule_profile_digest").is_none());
    }

    #[test]
    fn profile_copy_ratios_drive_automatic_unit_upgrades() {
        let mut profile = crate::rules::ABU_LEGACY_V1.profile().clone();
        profile.id = "custom-copy-ratio-test".into();
        profile.copies_per_star = vec![1, 2, 4];
        let profile = profile.validate().expect("custom profile validates");
        let mut game =
            Match::with_config_and_rule_profile(plugin(), 7, MatchConfig::two_player(), &profile);
        game.players[0].economy.bench = vec![
            OwnedUnit {
                instance_id: UnitInstanceId(1),
                def_id: crate::ids::DefId::new("u1"),
                cost: 1,
                star: 1,
            },
            OwnedUnit {
                instance_id: UnitInstanceId(2),
                def_id: crate::ids::DefId::new("u1"),
                cost: 1,
                star: 1,
            },
        ];
        let mut events = Vec::new();

        game.resolve_unit_upgrades(0, "u1", &mut events);

        assert_eq!(game.players[0].economy.bench.len(), 1);
        assert_eq!(game.players[0].economy.bench[0].star, 2);
        assert!(events
            .iter()
            .any(|event| matches!(event, Event::UnitUpgraded { star: 2, .. })));
    }

    #[test]
    fn profile_controls_loss_damage_while_legacy_keeps_its_formula() {
        let mut profile = crate::rules::ABU_LEGACY_V1.profile().clone();
        profile.id = "custom-damage-test".into();
        profile.loss_damage_base = 7;
        profile.loss_damage_per_survivor = 4;
        let profile = profile.validate().expect("custom profile validates");
        let game =
            Match::with_config_and_rule_profile(plugin(), 7, MatchConfig::two_player(), &profile);

        assert_eq!(game.loss_damage(3), 19);
        assert_eq!(
            two_human_match().loss_damage(3),
            LOSS_DAMAGE_BASE + 3 * LOSS_DAMAGE_PER_SURVIVOR
        );
    }

    #[test]
    fn grants_passive_xp_at_each_shop_after_the_first_round() {
        let mut m = two_human_match();
        assert_eq!(m.players[0].economy.xp, 0);
        assert_eq!(m.players[1].economy.xp, 0);

        m.apply(0, Command::EndShopPhase).unwrap();
        assert_eq!(m.players[0].economy.xp, 0);
        assert_eq!(m.players[1].economy.xp, 0);
        m.apply(1, Command::EndShopPhase).unwrap();

        assert_eq!(m.round(), 2);
        assert_eq!(m.players[0].economy.xp, crate::economy::PASSIVE_XP);
        assert_eq!(m.players[1].economy.xp, crate::economy::PASSIVE_XP);
        assert_eq!(m.players[0].economy.level, 2);
        assert_eq!(m.players[1].economy.level, 2);

        m.apply(0, Command::EndShopPhase).unwrap();
        m.apply(1, Command::EndShopPhase).unwrap();

        assert_eq!(m.round(), 3);
        assert_eq!(m.players[0].economy.xp, crate::economy::PASSIVE_XP * 2);
        assert_eq!(m.players[1].economy.xp, crate::economy::PASSIVE_XP * 2);
    }

    #[test]
    fn consecutive_results_update_streaks_and_streak_income() {
        let mut m = two_human_match();
        let shop_index = m.players[0]
            .shop
            .slots
            .iter()
            .position(Option::is_some)
            .expect("player zero should receive an offer");
        m.apply(
            0,
            Command::BuyUnit {
                shop_index: shop_index as u8,
            },
        )
        .unwrap();
        let instance_id = m.players[0].economy.bench[0].instance_id.0;
        m.apply(
            0,
            Command::PlaceUnit {
                unit_instance_id: instance_id,
                cell: (0, 0),
            },
        )
        .unwrap();

        let p0_before_first_income = m.players[0].economy.gold;
        let p1_before_first_income = m.players[1].economy.gold;
        m.apply(0, Command::EndShopPhase).unwrap();
        let first_round = m.apply(1, Command::EndShopPhase).unwrap();

        assert!(first_round.iter().any(|event| matches!(
            event,
            Event::StreakUpdated {
                player_id: 0,
                win_streak: 1,
                loss_streak: 0,
            }
        )));
        assert_eq!(m.players[0].win_streak, 1);
        assert_eq!(m.players[0].loss_streak, 0);
        assert_eq!(m.players[1].win_streak, 0);
        assert_eq!(m.players[1].loss_streak, 1);
        assert_eq!(
            m.players[0].economy.gold,
            p0_before_first_income
                + ROUND_INCOME_BASE
                + crate::economy::interest(p0_before_first_income)
                + crate::economy::streak_bonus(1)
        );
        assert_eq!(
            m.players[1].economy.gold,
            p1_before_first_income
                + ROUND_INCOME_BASE
                + crate::economy::interest(p1_before_first_income)
                + crate::economy::streak_bonus(1)
        );

        let p0_before_second_income = m.players[0].economy.gold;
        let p1_before_second_income = m.players[1].economy.gold;
        m.apply(0, Command::EndShopPhase).unwrap();
        m.apply(1, Command::EndShopPhase).unwrap();

        assert_eq!(m.players[0].win_streak, 2);
        assert_eq!(m.players[1].loss_streak, 2);
        assert_eq!(
            m.players[0].economy.gold,
            p0_before_second_income
                + ROUND_INCOME_BASE
                + crate::economy::interest(p0_before_second_income)
                + crate::economy::streak_bonus(2)
        );
        assert_eq!(
            m.players[1].economy.gold,
            p1_before_second_income
                + ROUND_INCOME_BASE
                + crate::economy::interest(p1_before_second_income)
                + crate::economy::streak_bonus(2)
        );
    }

    #[test]
    fn locked_shop_is_preserved_when_the_next_round_opens() {
        let mut m = two_human_match();
        let locked_offers = m.players[0].shop.slots.clone();
        m.apply(0, Command::LockShop).unwrap();
        m.apply(0, Command::EndShopPhase).unwrap();
        m.apply(1, Command::EndShopPhase).unwrap();

        assert_eq!(m.round(), 2);
        assert!(m.players[0].shop.is_locked);
        assert_eq!(m.players[0].shop.slots, locked_offers);
    }

    #[test]
    fn state_hash_includes_shop_lock_and_streak_inputs() {
        let baseline = two_human_match();
        let mut locked = two_human_match();
        locked.apply(0, Command::LockShop).unwrap();
        assert_ne!(baseline.state_hash(), locked.state_hash());

        let mut streaked = two_human_match();
        streaked.players[0].win_streak = 2;
        assert_ne!(baseline.state_hash(), streaked.state_hash());
    }

    #[test]
    fn new_match_opens_shop_with_ai_ready() {
        let m = Match::new(plugin(), 1);
        assert_eq!(m.phase(), Phase::Shop);
        assert!(m.players[1].shop_ready);
        assert!(!m.players[0].shop_ready);
        assert_eq!(m.players[0].hp, STARTING_HP);
    }

    #[test]
    fn two_human_match_accepts_commands_for_second_human_seat() {
        let mut m = two_human_match();
        let shop_index = m.players[1]
            .shop
            .slots
            .iter()
            .position(|offer| offer.is_some())
            .expect("second human should receive a shop offer");

        let events = m
            .apply(
                1,
                Command::BuyUnit {
                    shop_index: shop_index as u8,
                },
            )
            .expect("second human seat should be authorized");

        assert!(events
            .iter()
            .any(|event| matches!(event, Event::UnitBought { player_id: 1, .. })));
        assert_eq!(m.snapshot().players[1].bench.len(), 1);
    }

    #[test]
    fn two_human_match_waits_for_both_seats_before_combat() {
        let mut m = two_human_match();

        let first_events = m.apply(0, Command::EndShopPhase).unwrap();
        assert_eq!(m.phase(), Phase::Shop);
        assert!(!first_events
            .iter()
            .any(|event| matches!(event, Event::CombatResolved { .. })));

        let second_events = m.apply(1, Command::EndShopPhase).unwrap();
        assert!(second_events.iter().any(|event| matches!(
            event,
            Event::PhaseChanged {
                phase: Phase::Combat
            }
        )));
        assert!(m.round() >= 2 || m.phase() == Phase::MatchEnd);
    }

    #[test]
    fn two_human_command_sequence_is_deterministic() {
        let p = plugin();
        let mut a = Match::with_config(p.clone(), 42, MatchConfig::two_player());
        let mut b = Match::with_config(p, 42, MatchConfig::two_player());

        a.apply(0, Command::EndShopPhase).unwrap();
        a.apply(1, Command::EndShopPhase).unwrap();
        b.apply(0, Command::EndShopPhase).unwrap();
        b.apply(1, Command::EndShopPhase).unwrap();

        assert_eq!(a.state_hash(), b.state_hash());
        assert_eq!(a.snapshot(), b.snapshot());
    }

    #[test]
    fn end_shop_runs_combat_and_returns_to_shop_or_end() {
        let mut m = Match::new(plugin(), 7);
        let events = m.apply(0, Command::EndShopPhase).unwrap();
        assert!(events
            .iter()
            .any(|e| matches!(e, Event::CombatResolved { .. })));
        assert!(m.phase() == Phase::Shop || m.phase() == Phase::MatchEnd);
    }

    #[test]
    fn three_equal_copies_merge_into_a_two_star_survivor() {
        let mut m = Match::new(plugin(), 7);
        let mut last_events = Vec::new();
        for shop_index in 0..3 {
            last_events = m
                .apply(0, Command::BuyUnit { shop_index })
                .expect("starting gold buys three cost-one copies");
        }

        let snapshot = m.snapshot();
        assert_eq!(snapshot.players[0].bench.len(), 1);
        assert_eq!(snapshot.players[0].bench[0].instance_id, 1);
        assert_eq!(snapshot.players[0].bench[0].star, 2);
        assert!(last_events.iter().any(|event| matches!(
            event,
            Event::UnitUpgraded {
                player_id: 0,
                instance_id: 1,
                star: 2,
                ..
            }
        )));
    }

    #[test]
    fn local_to_combat_front_rows_face() {
        assert_eq!(local_to_combat(Side::A, (0, 0)), (0, 2));
        assert_eq!(local_to_combat(Side::A, (1, 1)), (1, 3));
        assert_eq!(local_to_combat(Side::B, (0, 0)), (0, 1));
        assert_eq!(local_to_combat(Side::B, (2, 1)), (2, 0));
    }

    #[test]
    fn state_hash_stable_across_clones_path() {
        let p = plugin();
        let mut a = Match::new(p.clone(), 42);
        let mut b = Match::new(p, 42);
        assert_eq!(a.state_hash(), b.state_hash());
        let _ = a.apply(0, Command::EndShopPhase);
        let _ = b.apply(0, Command::EndShopPhase);
        assert_eq!(a.state_hash(), b.state_hash());
    }

    #[test]
    fn state_hash_includes_next_instance_id_after_buy_and_sell() {
        let p = plugin();
        let mut advanced = Match::new(p.clone(), 42);
        let untouched = Match::new(p, 42);

        // Buying and selling restores the visible economy, pool, and shop
        // state, but the next id must remain part of the deterministic state:
        // a future purchase would otherwise produce a different replay while
        // reporting the same hash.
        advanced
            .apply(0, Command::BuyUnit { shop_index: 0 })
            .expect("initial offer should be purchasable");
        advanced
            .apply(
                0,
                Command::SellUnit {
                    unit_instance_id: 1,
                },
            )
            .expect("the purchased unit should be sellable");
        advanced.players[0].shop.slots[0] = untouched.players[0].shop.slots[0].clone();

        assert_ne!(advanced.state_hash(), untouched.state_hash());
    }

    #[test]
    fn nine_copies_cascade_to_three_stars_and_sell_returns_nine_pool_copies() {
        let mut game = Match::new(plugin(), 42);
        game.players[0].economy.gold = 9;
        let pool_before = game.pool.remaining("u1");

        let mut final_events = Vec::new();
        for _ in 0..9 {
            // Model nine copies drawn from the shared pool while keeping the
            // test independent of the random shop sequence.
            assert!(game.pool.take("u1"));
            game.players[0].shop.slots[0] = Some(crate::shop::ShopOffer {
                def_id: crate::ids::DefId::new("u1"),
                cost: 1,
            });
            final_events = game
                .apply(0, Command::BuyUnit { shop_index: 0 })
                .expect("injected offer should be purchasable");
        }

        let unit = game.players[0]
            .economy
            .bench
            .first()
            .expect("cascade leaves one survivor");
        assert_eq!(unit.instance_id.0, 1);
        assert_eq!(unit.star, 3);
        assert!(final_events.iter().any(|event| matches!(
            event,
            Event::UnitUpgraded {
                star: 2,
                instance_id: 7,
                ..
            }
        )));
        assert!(final_events.iter().any(|event| matches!(
            event,
            Event::UnitUpgraded {
                star: 3,
                instance_id: 1,
                ..
            }
        )));

        game.apply(
            0,
            Command::SellUnit {
                unit_instance_id: 1,
            },
        )
        .expect("three-star survivor should be sellable");
        assert!(game.players[0].economy.bench.is_empty());
        assert_eq!(game.pool.remaining("u1"), pool_before);
        assert_eq!(game.players[0].economy.gold, 9);
    }
}
