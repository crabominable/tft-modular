//! Opaque engine match checkpoints. This format is independent of replay data.

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::combat::CombatEvent;
use crate::match_state::{
    BoardUnit, CombatResultSnapshot, Match, MatchFormat, Phase, PlayerSeat, SeatKind,
    StateHashVersion, EIGHT_PLAYER_SEATS, LOCAL_BOARD_H, LOCAL_BOARD_W, STARTING_HP,
};
use crate::plugin::{sha256_hex, UnitDef, ValidatedPlugin};
use crate::pool::{UnitPool, SHOP_SIZE};
use crate::replay::{
    REPLAY_EIGHT_PLAYER_SCHEMA_VERSION, REPLAY_RULE_PROFILE_SCHEMA_VERSION, REPLAY_SCHEMA_VERSION,
};
use crate::rules::{rule_profile, RuleProfile};
use crate::shop::{OwnedUnit, PlayerEconomy, ShopOffer, ShopState, BENCH_CAPACITY, MAX_STAR};
use crate::{
    engine_version,
    ids::{DefId, UnitInstanceId},
    rng::{Rng, RngAlgorithm},
};
use std::collections::{BTreeMap, BTreeSet};

const MAGIC: &[u8; 8] = b"ABUMCP\0\0";
const VERSION: u16 = 2;
pub const MAX_MATCH_CHECKPOINT_BYTES: usize = 256 * 1024;
const MAX_COMBAT_EVENTS: usize = 16_384;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MatchCheckpoint {
    bytes: Vec<u8>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum CheckpointError {
    #[error("checkpoint is too large: {actual} bytes exceeds {max}")]
    TooLarge { actual: usize, max: usize },
    #[error("checkpoint envelope is malformed")]
    Malformed,
    #[error("unsupported checkpoint version {0}")]
    UnsupportedVersion(u16),
    #[error("checkpoint integrity digest mismatch")]
    Integrity,
    #[error("checkpoint JSON is invalid")]
    InvalidPayload,
    #[error("checkpoint does not match this engine, mod, or rule profile")]
    IdentityMismatch,
    #[error("checkpoint state is structurally invalid")]
    InvalidState,
    #[error("checkpoint state hash does not match reconstructed state")]
    StateHashMismatch,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Payload {
    engine_version: String,
    mod_hash: [u8; 32],
    seed: u64,
    rng_state: u64,
    rng_algorithm: RngAlgorithm,
    state_hash_version: StateHashVersion,
    format: FormatWire,
    controllers: Vec<ControllerWire>,
    phase: Phase,
    round: u32,
    pool: Vec<(String, u16)>,
    players: Vec<PlayerWire>,
    winner_player: Option<u8>,
    last_combat_events: Vec<CombatEvent>,
    last_combat_result: Option<CombatResultSnapshot>,
    rule_profile_id: Option<String>,
    rule_profile_digest: Option<String>,
    continuation_commitment: String,
    state_hash: u64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
enum FormatWire {
    Duel,
    EightPlayer,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
enum ControllerWire {
    Human,
    Ai,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PlayerWire {
    gold: i32,
    xp: u32,
    level: u8,
    next_instance_id: u32,
    bench: Vec<OwnedWire>,
    shop: Vec<Option<OfferWire>>,
    shop_locked: bool,
    board: Vec<BoardUnit>,
    hp: i32,
    shop_ready: bool,
    win_streak: u16,
    loss_streak: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct OwnedWire {
    instance_id: u32,
    def_id: String,
    cost: u8,
    star: u8,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct OfferWire {
    def_id: String,
    cost: u8,
}

impl MatchCheckpoint {
    pub fn capture(game: &Match) -> Result<Self, CheckpointError> {
        let mut payload = Payload {
            engine_version: engine_version().to_owned(),
            mod_hash: game.mod_hash,
            seed: game.seed,
            rng_state: game.rng.raw_state(),
            rng_algorithm: game.rng.algorithm(),
            state_hash_version: game.state_hash_version,
            format: match game.format {
                MatchFormat::Duel => FormatWire::Duel,
                MatchFormat::EightPlayer => FormatWire::EightPlayer,
            },
            controllers: game
                .seat_kinds
                .iter()
                .map(|seat| match seat {
                    SeatKind::Human => ControllerWire::Human,
                    SeatKind::Ai => ControllerWire::Ai,
                })
                .collect(),
            phase: game.phase,
            round: game.round,
            pool: game.pool.checkpoint_counts(),
            players: game
                .players
                .iter()
                .map(|player| PlayerWire {
                    gold: player.economy.gold,
                    xp: player.economy.xp,
                    level: player.economy.level,
                    next_instance_id: player.economy.next_instance_id(),
                    bench: player
                        .economy
                        .bench
                        .iter()
                        .map(|unit| OwnedWire {
                            instance_id: unit.instance_id.0,
                            def_id: unit.def_id.as_str().to_owned(),
                            cost: unit.cost,
                            star: unit.star,
                        })
                        .collect(),
                    shop: player
                        .shop
                        .slots
                        .iter()
                        .map(|slot| {
                            slot.as_ref().map(|offer| OfferWire {
                                def_id: offer.def_id.as_str().to_owned(),
                                cost: offer.cost,
                            })
                        })
                        .collect(),
                    shop_locked: player.shop.is_locked,
                    board: player.board.clone(),
                    hp: player.hp,
                    shop_ready: player.shop_ready,
                    win_streak: player.win_streak,
                    loss_streak: player.loss_streak,
                })
                .collect(),
            winner_player: game.winner_player,
            last_combat_events: game.last_combat_events.clone(),
            last_combat_result: game.last_combat_result.clone(),
            rule_profile_id: game.rule_profile_id.clone(),
            rule_profile_digest: game.rule_profile_digest.clone(),
            continuation_commitment: String::new(),
            state_hash: game.state_hash(),
        };
        payload.continuation_commitment = continuation_commitment(&payload)?;
        validate_payload(&payload, None)?;
        let payload_bytes =
            serde_json::to_vec(&payload).map_err(|_| CheckpointError::InvalidPayload)?;
        Self::from_payload_bytes(payload_bytes)
    }

    pub fn to_bytes(&self) -> Result<Vec<u8>, CheckpointError> {
        if self.bytes.len() > MAX_MATCH_CHECKPOINT_BYTES {
            return Err(CheckpointError::TooLarge {
                actual: self.bytes.len(),
                max: MAX_MATCH_CHECKPOINT_BYTES,
            });
        }
        Ok(self.bytes.clone())
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, CheckpointError> {
        if bytes.len() > MAX_MATCH_CHECKPOINT_BYTES {
            return Err(CheckpointError::TooLarge {
                actual: bytes.len(),
                max: MAX_MATCH_CHECKPOINT_BYTES,
            });
        }
        if bytes.len() < MAGIC.len() + 2 + 4 + 32 || &bytes[..MAGIC.len()] != MAGIC {
            return Err(CheckpointError::Malformed);
        }
        let version = u16::from_le_bytes([bytes[8], bytes[9]]);
        if version != VERSION {
            return Err(CheckpointError::UnsupportedVersion(version));
        }
        let payload_len = u32::from_le_bytes([bytes[10], bytes[11], bytes[12], bytes[13]]) as usize;
        let payload_start = 14usize;
        let payload_end = payload_start
            .checked_add(payload_len)
            .ok_or(CheckpointError::Malformed)?;
        if payload_end.checked_add(32) != Some(bytes.len()) {
            return Err(CheckpointError::Malformed);
        }
        let payload_bytes = &bytes[payload_start..payload_end];
        let digest = sha256_hex(payload_bytes);
        if decode_digest(&digest).as_slice() != &bytes[payload_end..] {
            return Err(CheckpointError::Integrity);
        }
        let payload: Payload =
            serde_json::from_slice(payload_bytes).map_err(|_| CheckpointError::InvalidPayload)?;
        validate_payload(&payload, None)?;
        let canonical =
            serde_json::to_vec(&payload).map_err(|_| CheckpointError::InvalidPayload)?;
        if canonical != payload_bytes {
            return Err(CheckpointError::InvalidPayload);
        }
        Ok(Self {
            bytes: bytes.to_vec(),
        })
    }

    pub fn restore(&self, plugin: ValidatedPlugin) -> Result<Match, CheckpointError> {
        let checkpoint = Self::from_bytes(&self.bytes)?;
        let payload = checkpoint.payload()?;
        validate_payload(&payload, Some(&plugin))?;
        let rule_profile = payload.rule_profile_id.as_deref().map(|id| {
            rule_profile(id)
                .expect("profile identity was validated")
                .clone()
        });
        let profile = rule_profile.as_ref().map(|profile| profile.profile());
        let data = plugin.clone().into_data();
        let pool = match profile {
            Some(profile) => {
                UnitPool::from_checkpoint_counts_with_profile(&data.units, &payload.pool, profile)
            }
            None => UnitPool::from_checkpoint_counts(&data.units, &payload.pool),
        }
        .ok_or(CheckpointError::InvalidState)?;
        let unit_index: BTreeMap<String, UnitDef> = data
            .units
            .iter()
            .map(|u| (u.id.as_str().to_owned(), u.clone()))
            .collect();
        let mut players = Vec::with_capacity(payload.players.len());
        for player in &payload.players {
            let mut economy = profile
                .map(PlayerEconomy::new_with_profile)
                .unwrap_or_else(PlayerEconomy::new);
            economy.gold = player.gold;
            economy.xp = player.xp;
            economy.level = player.level;
            economy.bench = player
                .bench
                .iter()
                .map(|unit| OwnedUnit {
                    instance_id: UnitInstanceId(unit.instance_id),
                    def_id: DefId::new(unit.def_id.clone()),
                    cost: unit.cost,
                    star: unit.star,
                })
                .collect();
            economy.set_next_instance_id(player.next_instance_id);
            let slots = player
                .shop
                .iter()
                .map(|offer| {
                    offer.as_ref().map(|offer| ShopOffer {
                        def_id: DefId::new(offer.def_id.clone()),
                        cost: offer.cost,
                    })
                })
                .collect();
            players.push(PlayerSeat {
                economy,
                shop: ShopState {
                    slots,
                    is_locked: player.shop_locked,
                },
                board: player.board.clone(),
                hp: player.hp,
                shop_ready: player.shop_ready,
                win_streak: player.win_streak,
                loss_streak: player.loss_streak,
            });
        }
        let game = Match {
            plugin: data,
            unit_index,
            rng: Rng::from_raw_state(payload.rng_state, payload.rng_algorithm),
            state_hash_version: payload.state_hash_version,
            seed: payload.seed,
            phase: payload.phase,
            round: payload.round,
            pool,
            players,
            seat_kinds: payload
                .controllers
                .iter()
                .map(|seat| match seat {
                    ControllerWire::Human => SeatKind::Human,
                    ControllerWire::Ai => SeatKind::Ai,
                })
                .collect(),
            format: match payload.format {
                FormatWire::Duel => MatchFormat::Duel,
                FormatWire::EightPlayer => MatchFormat::EightPlayer,
            },
            winner_player: payload.winner_player,
            last_combat_events: payload.last_combat_events,
            last_combat_result: payload.last_combat_result,
            mod_hash: payload.mod_hash,
            rule_profile_id: payload.rule_profile_id,
            rule_profile_digest: payload.rule_profile_digest,
            rule_profile,
        };
        if game.state_hash() != payload.state_hash {
            return Err(CheckpointError::StateHashMismatch);
        }
        Ok(game)
    }

    /// Verify that the engine state belongs to the replay envelope that wraps it.
    pub fn validate_replay_compatibility(
        &self,
        schema_version: u32,
        profile_id: Option<&str>,
        profile_digest: Option<&str>,
    ) -> Result<(), CheckpointError> {
        let checkpoint = Self::from_bytes(&self.bytes)?;
        let payload = checkpoint.payload()?;
        let profile_is_complete = profile_id.is_some() && profile_digest.is_some();
        let schema_is_profiled = schema_version == REPLAY_RULE_PROFILE_SCHEMA_VERSION;
        if !matches!(
            schema_version,
            0 | REPLAY_SCHEMA_VERSION
                | REPLAY_EIGHT_PLAYER_SCHEMA_VERSION
                | REPLAY_RULE_PROFILE_SCHEMA_VERSION
        ) || profile_id.is_some() != profile_digest.is_some()
            || profile_is_complete != schema_is_profiled
            || payload.rule_profile_id.as_deref() != profile_id
            || payload.rule_profile_digest.as_deref() != profile_digest
        {
            return Err(CheckpointError::IdentityMismatch);
        }
        let compatible_versions = matches!(
            (payload.rng_algorithm, payload.state_hash_version),
            (RngAlgorithm::ModuloV1, StateHashVersion::LegacyV1)
                | (RngAlgorithm::RejectionV2, StateHashVersion::CurrentV2)
        );
        if !compatible_versions
            || (schema_is_profiled
                && (payload.rng_algorithm != RngAlgorithm::RejectionV2
                    || payload.state_hash_version != StateHashVersion::CurrentV2))
        {
            return Err(CheckpointError::IdentityMismatch);
        }
        Ok(())
    }

    fn from_payload_bytes(payload: Vec<u8>) -> Result<Self, CheckpointError> {
        let total_len = 14usize
            .checked_add(payload.len())
            .and_then(|v| v.checked_add(32))
            .ok_or(CheckpointError::TooLarge {
                actual: usize::MAX,
                max: MAX_MATCH_CHECKPOINT_BYTES,
            })?;
        if total_len > MAX_MATCH_CHECKPOINT_BYTES {
            return Err(CheckpointError::TooLarge {
                actual: total_len,
                max: MAX_MATCH_CHECKPOINT_BYTES,
            });
        }
        let len = u32::try_from(payload.len()).map_err(|_| CheckpointError::TooLarge {
            actual: payload.len(),
            max: MAX_MATCH_CHECKPOINT_BYTES,
        })?;
        let mut bytes = Vec::with_capacity(total_len);
        bytes.extend_from_slice(MAGIC);
        bytes.extend_from_slice(&VERSION.to_le_bytes());
        bytes.extend_from_slice(&len.to_le_bytes());
        bytes.extend_from_slice(&payload);
        bytes.extend_from_slice(&decode_digest(&sha256_hex(&payload)));
        Ok(Self { bytes })
    }

    fn payload(&self) -> Result<Payload, CheckpointError> {
        let end = self.bytes.len() - 32;
        serde_json::from_slice(&self.bytes[14..end]).map_err(|_| CheckpointError::InvalidPayload)
    }
}

fn continuation_commitment(payload: &Payload) -> Result<String, CheckpointError> {
    let mut committed = payload.clone();
    committed.continuation_commitment.clear();
    let canonical = serde_json::to_vec(&committed).map_err(|_| CheckpointError::InvalidPayload)?;
    Ok(sha256_hex(&canonical))
}

fn decode_digest(hex: &str) -> Vec<u8> {
    (0..32)
        .map(|index| {
            u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).expect("SHA-256 is hexadecimal")
        })
        .collect()
}

fn validate_payload(
    payload: &Payload,
    plugin: Option<&ValidatedPlugin>,
) -> Result<(), CheckpointError> {
    if payload.continuation_commitment.len() != 64
        || !payload
            .continuation_commitment
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
        || continuation_commitment(payload)? != payload.continuation_commitment
    {
        return Err(CheckpointError::Integrity);
    }
    if payload.engine_version != engine_version() {
        return Err(CheckpointError::IdentityMismatch);
    }
    if let Some(plugin) = plugin {
        if payload.mod_hash != plugin.mod_hash() {
            return Err(CheckpointError::IdentityMismatch);
        }
    }
    let seats = match payload.format {
        FormatWire::Duel if payload.controllers.len() == 2 => 2,
        FormatWire::EightPlayer if payload.controllers.len() == EIGHT_PLAYER_SEATS => {
            EIGHT_PLAYER_SEATS
        }
        _ => return Err(CheckpointError::InvalidState),
    };
    if payload.round == 0
        || payload.players.len() != seats
        || payload.last_combat_events.len() > MAX_COMBAT_EVENTS
        || payload
            .winner_player
            .is_some_and(|winner| usize::from(winner) >= seats)
    {
        return Err(CheckpointError::InvalidState);
    }
    if let Some(result) = &payload.last_combat_result {
        if result
            .winner_player
            .is_some_and(|winner| usize::from(winner) >= seats)
            || (payload.format == FormatWire::Duel && !result.pairings.is_empty())
            || result.pairings.iter().any(|pairing| {
                usize::from(pairing.player_a) >= seats
                    || usize::from(pairing.player_b) >= seats
                    || pairing
                        .winner_player
                        .is_some_and(|winner| usize::from(winner) >= seats)
                    || usize::from(pairing.pairing_index) >= EIGHT_PLAYER_SEATS / 2
                    || pairing.living_a > 9
                    || pairing.living_b > 9
            })
        {
            return Err(CheckpointError::InvalidState);
        }
    }
    let profile = match (&payload.rule_profile_id, &payload.rule_profile_digest) {
        (None, None) => None,
        (Some(id), Some(digest)) => {
            let profile = rule_profile(id).ok_or(CheckpointError::IdentityMismatch)?;
            if profile.canonical_digest() != *digest {
                return Err(CheckpointError::IdentityMismatch);
            }
            Some(profile.profile())
        }
        _ => return Err(CheckpointError::InvalidState),
    };
    let compatible_versions = matches!(
        (payload.rng_algorithm, payload.state_hash_version),
        (RngAlgorithm::ModuloV1, StateHashVersion::LegacyV1)
            | (RngAlgorithm::RejectionV2, StateHashVersion::CurrentV2)
    );
    if !compatible_versions
        || (payload.rule_profile_id.is_some()
            && (payload.rng_algorithm != RngAlgorithm::RejectionV2
                || payload.state_hash_version != StateHashVersion::CurrentV2))
    {
        return Err(CheckpointError::InvalidState);
    }
    let unit_defs: BTreeMap<&str, &UnitDef> = plugin
        .map(|p| p.units.iter().map(|u| (u.id.as_str(), u)).collect())
        .unwrap_or_default();
    let mut pool_seen = BTreeSet::new();
    for (id, count) in &payload.pool {
        if id.is_empty() || !pool_seen.insert(id.as_str()) {
            return Err(CheckpointError::InvalidState);
        }
        if let Some(def) = unit_defs.get(id.as_str()) {
            let cost = usize::from(def.cost.clamp(1, 5));
            let max_copies = match profile {
                Some(profile) => profile.copies_per_cost.get(cost).copied().unwrap_or(0),
                None => crate::pool::COPIES_BY_COST[cost],
            };
            if *count > max_copies {
                return Err(CheckpointError::InvalidState);
            }
        }
    }
    if plugin.is_some() && payload.pool.len() != unit_defs.len() {
        return Err(CheckpointError::InvalidState);
    }
    let max_level = profile
        .map(|profile| profile.max_level)
        .unwrap_or(crate::economy::MAX_LEVEL);
    let starting_hp = profile
        .and_then(|profile| i32::try_from(profile.starting_hp).ok())
        .unwrap_or(STARTING_HP);
    let bench_capacity = profile
        .map(|profile| usize::from(profile.bench_capacity))
        .unwrap_or(BENCH_CAPACITY);
    let shop_size = profile
        .map(|profile| usize::from(profile.shop_size))
        .unwrap_or(SHOP_SIZE);
    let board_capacity = |level| {
        profile
            .map(|profile| crate::economy::board_cap_for_level_with_profile(level, profile))
            .unwrap_or_else(|| crate::economy::board_cap_for_level(level))
    };
    let max_star = profile.map(|profile| profile.max_star).unwrap_or(MAX_STAR);
    let mut represented: BTreeMap<&str, u32> = BTreeMap::new();
    for player in &payload.players {
        if player.gold < 0
            || player.level == 0
            || player.level > max_level
            || player.level
                != profile
                    .map(|profile| crate::economy::level_from_xp_with_profile(player.xp, profile))
                    .unwrap_or_else(|| crate::economy::level_from_xp(player.xp))
            || player.next_instance_id == 0
            || player.hp < 0
            || player.hp > starting_hp
            || player.bench.len() > bench_capacity
            || player.board.len() > usize::from(board_capacity(player.level))
            || player.shop.len() != shop_size
            || player.next_instance_id > 0x0100_0000
        {
            return Err(CheckpointError::InvalidState);
        }
        let mut ids = BTreeSet::new();
        let mut max_id = 0u32;
        for owned in &player.bench {
            validate_unit(
                &owned.def_id,
                owned.cost,
                owned.star,
                max_star,
                &unit_defs,
                plugin.is_some(),
            )?;
            if owned.instance_id == 0 || !ids.insert(owned.instance_id) {
                return Err(CheckpointError::InvalidState);
            }
            max_id = max_id.max(owned.instance_id);
            *represented.entry(&owned.def_id).or_default() +=
                u32::from(checkpoint_copies_for_star(owned.star, profile));
        }
        let mut cells = BTreeSet::new();
        for unit in &player.board {
            validate_unit(
                &unit.def_id,
                unit.cost,
                unit.star,
                max_star,
                &unit_defs,
                plugin.is_some(),
            )?;
            if unit.instance_id == 0
                || !ids.insert(unit.instance_id)
                || unit.cell.0 >= LOCAL_BOARD_W
                || unit.cell.1 >= LOCAL_BOARD_H
                || !cells.insert(unit.cell)
            {
                return Err(CheckpointError::InvalidState);
            }
            max_id = max_id.max(unit.instance_id);
            *represented.entry(&unit.def_id).or_default() +=
                u32::from(checkpoint_copies_for_star(unit.star, profile));
        }
        if player.next_instance_id <= max_id {
            return Err(CheckpointError::InvalidState);
        }
        for offer in player.shop.iter().flatten() {
            validate_unit(
                &offer.def_id,
                offer.cost,
                1,
                max_star,
                &unit_defs,
                plugin.is_some(),
            )?;
            *represented.entry(&offer.def_id).or_default() += 1;
        }
    }
    if plugin.is_some() {
        for (id, count) in &payload.pool {
            let total = u32::from(*count) + represented.get(id.as_str()).copied().unwrap_or(0);
            let def = unit_defs
                .get(id.as_str())
                .ok_or(CheckpointError::InvalidState)?;
            let cost = usize::from(def.cost.clamp(1, 5));
            let max_copies = match profile {
                Some(profile) => profile.copies_per_cost.get(cost).copied().unwrap_or(0),
                None => crate::pool::COPIES_BY_COST[cost],
            };
            if total != u32::from(max_copies) {
                return Err(CheckpointError::InvalidState);
            }
        }
    }
    for event in &payload.last_combat_events {
        for instance_id in [event.source.0, event.target.0] {
            let seat = (instance_id >> 24) as usize;
            let local_id = instance_id & 0x00ff_ffff;
            if seat >= seats
                || local_id == 0
                || local_id >= payload.players[seat].next_instance_id
                || event.tick > crate::combat::MAX_TICKS
            {
                return Err(CheckpointError::InvalidState);
            }
        }
    }
    Ok(())
}

fn validate_unit(
    id: &str,
    cost: u8,
    star: u8,
    max_star: u8,
    units: &BTreeMap<&str, &UnitDef>,
    check: bool,
) -> Result<(), CheckpointError> {
    if id.is_empty() || !(1..=max_star).contains(&star) || !(1..=5).contains(&cost) {
        return Err(CheckpointError::InvalidState);
    }
    if check && units.get(id).is_none_or(|def| def.cost != cost) {
        return Err(CheckpointError::InvalidState);
    }
    Ok(())
}

fn checkpoint_copies_for_star(star: u8, profile: Option<&RuleProfile>) -> u8 {
    profile
        .map(|profile| crate::shop::copies_for_star_with_profile(star, profile))
        .unwrap_or_else(|| crate::shop::copies_for_star(star))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::command::Command;
    use crate::plugin::{Manifest, PluginData, UnitStats};

    fn plugin() -> ValidatedPlugin {
        ValidatedPlugin::from_data(PluginData {
            manifest: Manifest {
                id: "checkpoint-internal".into(),
                name: "Checkpoint internal".into(),
                version: "1.0.0".into(),
                api_version: "1.0.0".into(),
                description: None,
            },
            units: vec![UnitDef {
                id: DefId::new("one"),
                name: "One".into(),
                cost: 1,
                traits: vec![],
                ability_id: None,
                stats: UnitStats {
                    hp: 100,
                    atk: 10,
                    armor: 0,
                    mr: 0,
                    range: 1,
                    attack_speed_milli: 1000,
                },
            }],
            traits: vec![],
            abilities: vec![],
        })
        .unwrap()
    }

    fn payload_with_owned_unit() -> (Payload, ValidatedPlugin) {
        let validated = plugin();
        let mut game = Match::with_config(
            validated.clone(),
            5,
            crate::match_state::MatchConfig::two_player(),
        );
        game.apply(0, Command::BuyUnit { shop_index: 0 }).unwrap();
        let checkpoint = MatchCheckpoint::capture(&game).unwrap();
        (checkpoint.payload().unwrap(), validated)
    }

    fn resealed(payload: &Payload) -> MatchCheckpoint {
        let mut payload = payload.clone();
        payload.continuation_commitment = continuation_commitment(&payload).unwrap();
        MatchCheckpoint::from_payload_bytes(serde_json::to_vec(&payload).unwrap()).unwrap()
    }

    #[test]
    fn rejects_wrong_engine_profile_and_seat_shape_after_resealing() {
        let (mut payload, validated) = payload_with_owned_unit();
        payload.engine_version = "other-engine".into();
        assert_eq!(
            resealed(&payload).restore(validated.clone()).err().unwrap(),
            CheckpointError::IdentityMismatch
        );

        let (mut payload, validated) = payload_with_owned_unit();
        payload.rule_profile_id = Some("unknown-profile".into());
        payload.rule_profile_digest = Some("0".repeat(64));
        assert_eq!(
            resealed(&payload).restore(validated.clone()).err().unwrap(),
            CheckpointError::IdentityMismatch
        );

        let (mut payload, validated) = payload_with_owned_unit();
        payload.format = FormatWire::EightPlayer;
        assert_eq!(
            resealed(&payload).restore(validated).err().unwrap(),
            CheckpointError::InvalidState
        );
    }

    #[test]
    fn rejects_duplicate_unknown_units_and_impossible_pool_allocator_or_state() {
        let (mut payload, validated) = payload_with_owned_unit();
        let duplicate = payload.players[0].bench[0].clone();
        payload.players[0].bench.push(duplicate);
        assert_eq!(
            resealed(&payload).restore(validated.clone()).err().unwrap(),
            CheckpointError::InvalidState
        );

        let (mut payload, validated) = payload_with_owned_unit();
        payload.players[0].shop[0] = Some(OfferWire {
            def_id: "not-in-plugin".into(),
            cost: 1,
        });
        assert_eq!(
            resealed(&payload).restore(validated.clone()).err().unwrap(),
            CheckpointError::InvalidState
        );

        let (mut payload, validated) = payload_with_owned_unit();
        payload.pool[0].1 = 31;
        assert_eq!(
            resealed(&payload).restore(validated.clone()).err().unwrap(),
            CheckpointError::InvalidState
        );

        let (mut payload, validated) = payload_with_owned_unit();
        payload.players[0].next_instance_id = 1;
        assert_eq!(
            resealed(&payload).restore(validated.clone()).err().unwrap(),
            CheckpointError::InvalidState
        );

        let (mut payload, validated) = payload_with_owned_unit();
        payload.round = 0;
        assert_eq!(
            resealed(&payload).restore(validated).err().unwrap(),
            CheckpointError::InvalidState
        );
    }
}
