//! Versioned numeric rule profiles for deterministic matches.

use std::sync::LazyLock;

pub const RULE_PROFILE_SCHEMA_VERSION: u16 = 1;
pub const ABU_LEGACY_V1_ID: &str = "abu-legacy-v1";

const MAX_PROFILE_ID_BYTES: usize = 64;
const MAX_PROFILE_LEVELS: u8 = 9;
const MAX_PROFILE_COST_TIERS: usize = 5;
const MAX_PROFILE_SHOP_SIZE: u8 = 16;
const MAX_PROFILE_CAPACITY: u8 = 64;
const MAX_PROFILE_RULE_VALUE: u32 = 1_000_000;
const MAX_PROFILE_COPIES: u16 = 1_000;
const MAX_PROFILE_STAR: u8 = 9;
const MAX_PROFILE_STREAK_ENTRIES: usize = 65;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuleProfile {
    pub id: String,
    pub schema_version: u16,
    pub max_level: u8,
    pub xp_thresholds: Vec<u32>,
    pub passive_xp: u32,
    pub starting_gold: u32,
    pub round_income_base: u32,
    pub interest_gold_step: u32,
    pub interest_cap: u32,
    pub streak_bonus_by_length: Vec<u32>,
    pub buy_xp_cost: u32,
    pub buy_xp_amount: u32,
    pub reroll_cost: u32,
    pub shop_size: u8,
    pub shop_odds: Vec<Vec<u8>>,
    pub copies_per_cost: Vec<u16>,
    pub max_star: u8,
    pub copies_per_star: Vec<u8>,
    pub bench_capacity: u8,
    pub board_capacity_by_level: Vec<u8>,
    pub starting_hp: u32,
    pub loss_damage_base: u32,
    pub loss_damage_per_survivor: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RuleProfileValidationError {
    InvalidId,
    UnknownSchemaVersion(u16),
    InvalidDimensions,
    InvalidRuleValue,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedRuleProfile(RuleProfile);

impl RuleProfile {
    pub fn validate(self) -> Result<ValidatedRuleProfile, RuleProfileValidationError> {
        let valid_id = !self.id.is_empty()
            && self.id.len() <= MAX_PROFILE_ID_BYTES
            && self.id.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'_'
            })
            && self.id.as_bytes()[0].is_ascii_alphanumeric()
            && self.id.as_bytes()[self.id.len() - 1].is_ascii_alphanumeric();
        if !valid_id {
            return Err(RuleProfileValidationError::InvalidId);
        }
        if self.schema_version != RULE_PROFILE_SCHEMA_VERSION {
            return Err(RuleProfileValidationError::UnknownSchemaVersion(
                self.schema_version,
            ));
        }
        if !(1..=MAX_PROFILE_LEVELS).contains(&self.max_level)
            || self.xp_thresholds.len() != usize::from(self.max_level)
            || self.board_capacity_by_level.len() != usize::from(self.max_level)
            || self.shop_odds.len() != usize::from(self.max_level)
            || self.copies_per_cost.len() < 2
            || self.copies_per_cost.len() > MAX_PROFILE_COST_TIERS + 1
            || self
                .shop_odds
                .iter()
                .any(|row| row.len() != self.copies_per_cost.len() - 1)
            || !(1..=MAX_PROFILE_STAR).contains(&self.max_star)
            || self.copies_per_star.len() != usize::from(self.max_star)
            || self.streak_bonus_by_length.is_empty()
            || self.streak_bonus_by_length.len() > MAX_PROFILE_STREAK_ENTRIES
        {
            return Err(RuleProfileValidationError::InvalidDimensions);
        }

        let bounded_positive = |value: u32| (1..=MAX_PROFILE_RULE_VALUE).contains(&value);
        if !bounded_positive(self.passive_xp)
            || !bounded_positive(self.starting_gold)
            || !bounded_positive(self.round_income_base)
            || !bounded_positive(self.interest_gold_step)
            || !bounded_positive(self.interest_cap)
            || !bounded_positive(self.buy_xp_cost)
            || !bounded_positive(self.buy_xp_amount)
            || !bounded_positive(self.reroll_cost)
            || !bounded_positive(self.starting_hp)
            || !bounded_positive(self.loss_damage_base)
            || !bounded_positive(self.loss_damage_per_survivor)
            || !(1..=MAX_PROFILE_SHOP_SIZE).contains(&self.shop_size)
            || !(1..=MAX_PROFILE_CAPACITY).contains(&self.bench_capacity)
            || self.xp_thresholds.first() != Some(&0)
            || self
                .xp_thresholds
                .iter()
                .any(|xp| *xp > MAX_PROFILE_RULE_VALUE)
            || self.xp_thresholds.windows(2).any(|pair| pair[0] >= pair[1])
            || self.shop_odds.iter().any(|row| {
                row.iter().any(|odds| *odds > 100)
                    || row.iter().map(|odds| u16::from(*odds)).sum::<u16>() != 100
            })
            || self.copies_per_cost.first() != Some(&0)
            || self.copies_per_cost[1..]
                .iter()
                .any(|copies| *copies == 0 || *copies > MAX_PROFILE_COPIES)
            || self.copies_per_star.first() != Some(&1)
            || self
                .copies_per_star
                .iter()
                .any(|copies| *copies == 0 || *copies > 100)
            || self
                .copies_per_star
                .windows(2)
                .any(|pair| pair[0] >= pair[1])
            || self
                .copies_per_star
                .windows(2)
                .any(|pair| pair[1] % pair[0] != 0)
            || self
                .streak_bonus_by_length
                .first()
                .is_some_and(|bonus| *bonus != 0)
            || self
                .streak_bonus_by_length
                .iter()
                .any(|bonus| *bonus > MAX_PROFILE_RULE_VALUE)
            || self
                .streak_bonus_by_length
                .windows(2)
                .any(|pair| pair[0] > pair[1])
            || self.board_capacity_by_level.iter().any(|capacity| {
                *capacity == 0 || *capacity > MAX_PROFILE_CAPACITY || *capacity > self.max_level
            })
            || self
                .board_capacity_by_level
                .windows(2)
                .any(|pair| pair[0] > pair[1])
        {
            return Err(RuleProfileValidationError::InvalidRuleValue);
        }

        Ok(ValidatedRuleProfile(self))
    }
}

pub static ABU_LEGACY_V1: LazyLock<ValidatedRuleProfile> = LazyLock::new(|| {
    RuleProfile {
        id: ABU_LEGACY_V1_ID.to_owned(),
        schema_version: RULE_PROFILE_SCHEMA_VERSION,
        max_level: 9,
        xp_thresholds: vec![0, 2, 6, 10, 20, 36, 56, 80, 100],
        passive_xp: 2,
        starting_gold: 3,
        round_income_base: 5,
        interest_gold_step: 10,
        interest_cap: 5,
        streak_bonus_by_length: vec![0, 0, 1, 1, 2, 3],
        buy_xp_cost: 4,
        buy_xp_amount: 4,
        reroll_cost: 2,
        shop_size: 5,
        shop_odds: vec![
            vec![100, 0, 0, 0, 0],
            vec![100, 0, 0, 0, 0],
            vec![75, 25, 0, 0, 0],
            vec![55, 30, 15, 0, 0],
            vec![45, 33, 20, 2, 0],
            vec![30, 40, 25, 5, 0],
            vec![19, 30, 35, 15, 1],
            vec![18, 25, 32, 22, 3],
            vec![10, 20, 25, 35, 10],
        ],
        copies_per_cost: vec![0, 30, 25, 18, 10, 9],
        max_star: 3,
        copies_per_star: vec![1, 3, 9],
        bench_capacity: 9,
        board_capacity_by_level: vec![1, 2, 3, 4, 5, 6, 7, 8, 9],
        starting_hp: 20,
        loss_damage_base: 2,
        loss_damage_per_survivor: 1,
    }
    .validate()
    .expect("built-in abu-legacy-v1 profile must remain valid")
});

/// Resolve a built-in validated profile by stable identifier.
pub fn rule_profile(id: &str) -> Option<&'static ValidatedRuleProfile> {
    if id == ABU_LEGACY_V1_ID {
        Some(&ABU_LEGACY_V1)
    } else {
        None
    }
}

impl ValidatedRuleProfile {
    pub fn profile(&self) -> &RuleProfile {
        &self.0
    }

    /// Stable SHA-256 digest over the profile's canonical binary encoding.
    ///
    /// The encoding is versioned and writes fields in declaration-independent
    /// order, with little-endian integers and length-prefixed vectors.
    pub fn canonical_digest(&self) -> String {
        crate::plugin::sha256_hex(&self.canonical_bytes())
    }

    fn canonical_bytes(&self) -> Vec<u8> {
        let p = self.profile();
        let mut bytes = b"ABU_RULE_PROFILE\0".to_vec();
        bytes.extend_from_slice(&p.schema_version.to_le_bytes());
        push_string(&mut bytes, &p.id);
        bytes.push(p.max_level);
        push_u32_vec(&mut bytes, &p.xp_thresholds);
        bytes.extend_from_slice(&p.passive_xp.to_le_bytes());
        bytes.extend_from_slice(&p.starting_gold.to_le_bytes());
        bytes.extend_from_slice(&p.round_income_base.to_le_bytes());
        bytes.extend_from_slice(&p.interest_gold_step.to_le_bytes());
        bytes.extend_from_slice(&p.interest_cap.to_le_bytes());
        push_u32_vec(&mut bytes, &p.streak_bonus_by_length);
        bytes.extend_from_slice(&p.buy_xp_cost.to_le_bytes());
        bytes.extend_from_slice(&p.buy_xp_amount.to_le_bytes());
        bytes.extend_from_slice(&p.reroll_cost.to_le_bytes());
        bytes.push(p.shop_size);
        push_u32(&mut bytes, p.shop_odds.len() as u32);
        for row in &p.shop_odds {
            push_u32(&mut bytes, row.len() as u32);
            bytes.extend_from_slice(row);
        }
        push_u32(&mut bytes, p.copies_per_cost.len() as u32);
        for value in &p.copies_per_cost {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.push(p.max_star);
        push_u32(&mut bytes, p.copies_per_star.len() as u32);
        bytes.extend_from_slice(&p.copies_per_star);
        bytes.push(p.bench_capacity);
        push_u32(&mut bytes, p.board_capacity_by_level.len() as u32);
        bytes.extend_from_slice(&p.board_capacity_by_level);
        bytes.extend_from_slice(&p.starting_hp.to_le_bytes());
        bytes.extend_from_slice(&p.loss_damage_base.to_le_bytes());
        bytes.extend_from_slice(&p.loss_damage_per_survivor.to_le_bytes());
        bytes
    }
}

fn push_u32(bytes: &mut Vec<u8>, value: u32) {
    bytes.extend_from_slice(&value.to_le_bytes());
}

fn push_string(bytes: &mut Vec<u8>, value: &str) {
    push_u32(bytes, value.len() as u32);
    bytes.extend_from_slice(value.as_bytes());
}

fn push_u32_vec(bytes: &mut Vec<u8>, values: &[u32]) {
    push_u32(bytes, values.len() as u32);
    for value in values {
        push_u32(bytes, *value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::economy::{
        board_cap_for_level, interest, level_from_xp, streak_bonus, INTEREST_CAP,
        INTEREST_GOLD_STEP, MAX_LEVEL, PASSIVE_XP, XP_THRESHOLDS,
    };
    use crate::match_state::{
        LOSS_DAMAGE_BASE, LOSS_DAMAGE_PER_SURVIVOR, ROUND_INCOME_BASE, STARTING_HP,
    };
    use crate::pool::{UnitPool, COPIES_BY_COST, SHOP_SIZE};
    use crate::shop::{
        copies_for_star, BENCH_CAPACITY, BUY_XP_AMOUNT, BUY_XP_COST, MAX_STAR, REROLL_COST,
        STARTING_GOLD,
    };

    fn legacy_values() -> RuleProfile {
        RuleProfile {
            id: "abu-legacy-v1".into(),
            schema_version: 1,
            max_level: 9,
            xp_thresholds: vec![0, 2, 6, 10, 20, 36, 56, 80, 100],
            passive_xp: 2,
            starting_gold: 3,
            round_income_base: 5,
            interest_gold_step: 10,
            interest_cap: 5,
            streak_bonus_by_length: vec![0, 0, 1, 1, 2, 3],
            buy_xp_cost: 4,
            buy_xp_amount: 4,
            reroll_cost: 2,
            shop_size: 5,
            shop_odds: vec![
                vec![100, 0, 0, 0, 0],
                vec![100, 0, 0, 0, 0],
                vec![75, 25, 0, 0, 0],
                vec![55, 30, 15, 0, 0],
                vec![45, 33, 20, 2, 0],
                vec![30, 40, 25, 5, 0],
                vec![19, 30, 35, 15, 1],
                vec![18, 25, 32, 22, 3],
                vec![10, 20, 25, 35, 10],
            ],
            copies_per_cost: vec![0, 30, 25, 18, 10, 9],
            max_star: 3,
            copies_per_star: vec![1, 3, 9],
            bench_capacity: 9,
            board_capacity_by_level: vec![1, 2, 3, 4, 5, 6, 7, 8, 9],
            starting_hp: 20,
            loss_damage_base: 2,
            loss_damage_per_survivor: 1,
        }
    }

    #[test]
    fn valid_legacy_values_can_be_validated() {
        let validated = legacy_values()
            .validate()
            .expect("current legacy values should satisfy profile invariants");

        assert_eq!(validated.profile(), &legacy_values());
    }

    #[test]
    fn rejects_non_integral_copy_upgrade_ratios() {
        let mut profile = legacy_values();
        profile.copies_per_star = vec![1, 2, 5];

        assert_eq!(
            profile.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue
        );
    }

    #[test]
    fn abu_legacy_catalog_matches_current_engine_values() {
        let profile = rule_profile(ABU_LEGACY_V1_ID)
            .expect("the legacy profile should be in the built-in catalog")
            .profile();

        assert_eq!(profile.id, ABU_LEGACY_V1_ID);
        assert_eq!(profile.schema_version, RULE_PROFILE_SCHEMA_VERSION);
        assert_eq!(profile.max_level, MAX_LEVEL);
        assert_eq!(profile.xp_thresholds.as_slice(), XP_THRESHOLDS);
        assert_eq!(profile.passive_xp, PASSIVE_XP);
        assert_eq!(profile.interest_gold_step, INTEREST_GOLD_STEP as u32);
        assert_eq!(profile.interest_cap, INTEREST_CAP as u32);
        assert_eq!(profile.starting_gold, STARTING_GOLD as u32);
        assert_eq!(profile.round_income_base, ROUND_INCOME_BASE as u32);
        assert_eq!(profile.buy_xp_cost, BUY_XP_COST as u32);
        assert_eq!(profile.buy_xp_amount, BUY_XP_AMOUNT);
        assert_eq!(profile.reroll_cost, REROLL_COST as u32);
        assert_eq!(profile.shop_size as usize, SHOP_SIZE);
        assert_eq!(profile.copies_per_cost.as_slice(), COPIES_BY_COST);
        assert_eq!(profile.max_star, MAX_STAR);
        assert_eq!(profile.bench_capacity as usize, BENCH_CAPACITY);
        assert_eq!(profile.starting_hp, STARTING_HP as u32);
        assert_eq!(profile.loss_damage_base, LOSS_DAMAGE_BASE as u32);
        assert_eq!(
            profile.loss_damage_per_survivor,
            LOSS_DAMAGE_PER_SURVIVOR as u32,
        );

        for level in 1..=MAX_LEVEL {
            let index = usize::from(level - 1);
            assert_eq!(
                profile.board_capacity_by_level[index],
                board_cap_for_level(level)
            );
            assert_eq!(
                profile.shop_odds[index].as_slice(),
                UnitPool::odds_for_level(level),
            );
            assert_eq!(level_from_xp(profile.xp_thresholds[index]), level);
        }
        for gold in [-10, 0, 9, 10, 49, 50, 999] {
            let profile_interest = if gold <= 0 {
                0
            } else {
                (gold as u32 / profile.interest_gold_step).min(profile.interest_cap) as i32
            };
            assert_eq!(interest(gold), profile_interest);
        }
        for streak in 0..=20 {
            let index = usize::from(streak).min(profile.streak_bonus_by_length.len() - 1);
            assert_eq!(
                streak_bonus(streak) as u32,
                profile.streak_bonus_by_length[index],
            );
        }
        for star in 1..=profile.max_star {
            assert_eq!(
                profile.copies_per_star[usize::from(star - 1)],
                copies_for_star(star),
            );
        }
    }

    #[test]
    fn profile_catalog_does_not_resolve_unknown_identifiers() {
        assert!(rule_profile("abu-future-v1").is_none());
        assert!(rule_profile("").is_none());
    }

    #[test]
    fn canonical_profile_digest_is_stable_and_covers_all_fields() {
        let profile = rule_profile(ABU_LEGACY_V1_ID).unwrap();
        let digest = profile.canonical_digest();
        assert_eq!(
            digest,
            "70b6f944483e41decd542510e168b3c62c385fcc87622ab0939a00e6ef6b97ec"
        );
        assert_eq!(digest, profile.canonical_digest());
        assert_eq!(digest.len(), 64);
        assert!(digest.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(
            digest,
            RuleProfile {
                passive_xp: 3,
                ..legacy_values()
            }
            .validate()
            .unwrap()
            .canonical_digest()
        );
    }

    #[test]
    fn rejects_empty_or_overlong_profile_ids() {
        for id in [String::new(), "a".repeat(65)] {
            let error = RuleProfile {
                id,
                ..legacy_values()
            }
            .validate()
            .expect_err("invalid profile ids must fail validation");
            assert_eq!(error, RuleProfileValidationError::InvalidId);
        }
    }

    #[test]
    fn rejects_unknown_profile_schema_versions() {
        let error = RuleProfile {
            schema_version: 2,
            ..legacy_values()
        }
        .validate()
        .expect_err("unknown schema versions must fail validation");

        assert_eq!(error, RuleProfileValidationError::UnknownSchemaVersion(2));
    }

    #[test]
    fn rejects_level_counts_outside_the_supported_range() {
        for max_level in [0, 10] {
            let error = RuleProfile {
                max_level,
                ..legacy_values()
            }
            .validate()
            .expect_err("unsupported level counts must fail validation");
            assert_eq!(error, RuleProfileValidationError::InvalidDimensions);
        }
    }

    #[test]
    fn rejects_odds_and_capacity_tables_with_inconsistent_dimensions() {
        let mut wrong_level_count = legacy_values();
        wrong_level_count.shop_odds.pop();
        assert_eq!(
            wrong_level_count.validate().unwrap_err(),
            RuleProfileValidationError::InvalidDimensions,
        );

        let mut wrong_tier_count = legacy_values();
        wrong_tier_count.shop_odds[0].pop();
        assert_eq!(
            wrong_tier_count.validate().unwrap_err(),
            RuleProfileValidationError::InvalidDimensions,
        );

        let mut wrong_capacity_count = legacy_values();
        wrong_capacity_count.board_capacity_by_level.pop();
        assert_eq!(
            wrong_capacity_count.validate().unwrap_err(),
            RuleProfileValidationError::InvalidDimensions,
        );

        let mut wrong_star_count = legacy_values();
        wrong_star_count.copies_per_star.pop();
        assert_eq!(
            wrong_star_count.validate().unwrap_err(),
            RuleProfileValidationError::InvalidDimensions,
        );
    }

    #[test]
    fn rejects_odds_that_are_out_of_range_or_do_not_sum_to_one_hundred() {
        let mut bad_sum = legacy_values();
        bad_sum.shop_odds[0][0] = 99;
        assert_eq!(
            bad_sum.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );

        let mut bad_range = legacy_values();
        bad_range.shop_odds[0][0] = 101;
        assert_eq!(
            bad_range.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );
    }

    #[test]
    fn rejects_zero_costs_copies_and_capacities() {
        let mut zero_cost = legacy_values();
        zero_cost.reroll_cost = 0;
        assert_eq!(
            zero_cost.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );

        let mut zero_copies = legacy_values();
        zero_copies.copies_per_cost[1] = 0;
        assert_eq!(
            zero_copies.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );

        let mut zero_capacity = legacy_values();
        zero_capacity.bench_capacity = 0;
        assert_eq!(
            zero_capacity.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );

        let mut zero_board_capacity = legacy_values();
        zero_board_capacity.board_capacity_by_level[0] = 0;
        assert_eq!(
            zero_board_capacity.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );

        let mut excessive_board_capacity = legacy_values();
        excessive_board_capacity.board_capacity_by_level[0] = 10;
        assert_eq!(
            excessive_board_capacity.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );
    }

    #[test]
    fn rejects_values_that_can_exceed_profile_limits() {
        let mut huge_shop = legacy_values();
        huge_shop.shop_size = 17;
        assert_eq!(
            huge_shop.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );

        let mut huge_xp = legacy_values();
        huge_xp.xp_thresholds[8] = 1_000_001;
        assert_eq!(
            huge_xp.validate().unwrap_err(),
            RuleProfileValidationError::InvalidRuleValue,
        );
    }
}
