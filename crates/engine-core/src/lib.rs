// crates/engine-core/src/lib.rs
#![deny(unsafe_code)]

pub mod combat;
pub mod command;
pub mod economy;
pub mod fixed;
pub mod hash_state;
pub mod ids;
pub mod match_state;
pub mod plugin;
pub mod pool;
pub mod replay;
pub mod rng;
pub mod rules;
pub mod shop;
pub mod traits;

pub use combat::{
    attack_interval_ticks, valid_spawn, CombatEvent, CombatResult, CombatState, CombatUnit, Pos,
    Side, BOARD_SIZE, MANA_PER_ATTACK, MAX_TICKS, TICK_MS,
};
pub use command::Command;
pub use economy::{
    board_cap_for_level, interest, level_from_xp, streak_bonus, MAX_LEVEL, XP_THRESHOLDS,
};
pub use fixed::{fp_from_i64, fp_mul, Fp, FP_ONE};
pub use hash_state::{fnv1a_64, StateHasher, FNV_OFFSET, FNV_PRIME};
pub use ids::{DefId, PlayerId, UnitInstanceId};
pub use match_state::{
    round_robin_eight_player_pairings, BoardUnit, CheckpointError, CombatPairingSnapshot,
    CoreError, Event, Match, MatchCheckpoint, MatchConfig, MatchSnapshot, OwnedUnitSnap, Phase,
    PlayerSnapshot, SeatKind, ShopOfferSnap, EIGHT_PLAYER_SEATS, LOSS_DAMAGE_BASE,
    MAX_MATCH_CHECKPOINT_BYTES, ROUND_INCOME_BASE, STARTING_HP,
};
pub use plugin::{
    canonical_bundle_hash, AbilityDef, AbilityEffect, AbilityTrigger, EffectType, Manifest,
    PluginData, PluginError, Scaling, StatKind, Targeting, TargetingType, TraitBreakpoint,
    TraitDef, TraitModifier, UnitDef, UnitStats, ValidatedPlugin,
};
pub use pool::{UnitPool, COPIES_BY_COST, SHOP_SIZE};
pub use replay::{
    replay_match_with_mod_hash, run_commands, run_replay, run_replay_checked,
    run_replay_with_mod_hash, Replay, ReplayError, ReplayInput, ReplayMatchMode,
    MAX_REPLAY_COMMANDS, MAX_REPLAY_COMMAND_BYTES, MAX_REPLAY_JSON_BYTES, REPLAY_API_VERSION,
    REPLAY_EIGHT_PLAYER_SCHEMA_VERSION, REPLAY_RULE_PROFILE_SCHEMA_VERSION, REPLAY_SCHEMA_VERSION,
};
pub use rng::Rng;
pub use shop::{
    buy, buy_xp, refresh_shop, reroll, return_shop_to_pool, sell, OwnedUnit, PlayerEconomy,
    ShopError, ShopOffer, ShopState, BENCH_CAPACITY, BUY_XP_AMOUNT, BUY_XP_COST, REROLL_COST,
    STARTING_GOLD,
};
pub use traits::{aggregate_board_traits, apply_active_traits, ActiveTrait};

pub fn engine_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_semver_like() {
        assert!(!engine_version().is_empty());
    }
}
