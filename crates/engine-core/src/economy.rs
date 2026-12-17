//! Gold interest, XP/level thresholds, and board capacity.

use crate::rules::RuleProfile;

/// Cumulative XP required to reach levels 1..=9 (index = level - 1).
///
/// From plan: `2→2, 3→6, 4→10, 5→20, 6→36, 7→56, 8→80, 9→100`.
pub const XP_THRESHOLDS: [u32; 9] = [0, 2, 6, 10, 20, 36, 56, 80, 100];

/// Maximum player level in MVP.
pub const MAX_LEVEL: u8 = 9;

/// Passive XP granted to each active player at the start of every shop round after round 1.
pub const PASSIVE_XP: u32 = 2;
/// Gold required for one point of interest.
pub const INTEREST_GOLD_STEP: i32 = 10;
/// Maximum interest awarded in a round.
pub const INTEREST_CAP: i32 = 5;

/// Interest: `min(5, gold / 10)` (integer division). Negative gold yields 0.
pub fn interest(gold: i32) -> i32 {
    if gold <= 0 {
        return 0;
    }
    (gold / INTEREST_GOLD_STEP).min(INTEREST_CAP)
}

/// Interest calculated from an explicit validated profile.
pub fn interest_with_profile(gold: i32, profile: &RuleProfile) -> i32 {
    if gold <= 0 {
        return 0;
    }
    let step = i32::try_from(profile.interest_gold_step)
        .unwrap_or(i32::MAX)
        .max(1);
    let cap = i32::try_from(profile.interest_cap).unwrap_or(i32::MAX);
    (gold / step).min(cap)
}

/// Gold bonus granted for consecutive wins or losses:
/// - 0..=1 streak: +0 gold
/// - 2..=3 streak: +1 gold
/// - 4 streak: +2 gold
/// - 5+ streak: +3 gold
pub fn streak_bonus(streak: u16) -> i32 {
    match streak {
        0..=1 => 0,
        2..=3 => 1,
        4 => 2,
        _ => 3,
    }
}

/// Streak income indexed by its configured length, capped at the final entry.
pub fn streak_bonus_with_profile(streak: u16, profile: &RuleProfile) -> i32 {
    let index = usize::from(streak);
    let bonus = profile
        .streak_bonus_by_length
        .get(index)
        .or_else(|| profile.streak_bonus_by_length.last())
        .copied()
        .unwrap_or(0);
    i32::try_from(bonus).unwrap_or(i32::MAX)
}

/// Level derived from total cumulative XP (clamped to 1..=9).
pub fn level_from_xp(xp: u32) -> u8 {
    let mut level = 1u8;
    for (idx, &need) in XP_THRESHOLDS.iter().enumerate().skip(1) {
        if xp >= need {
            level = (idx as u8) + 1;
        } else {
            break;
        }
    }
    level.min(MAX_LEVEL)
}

/// Level derived from a profile's cumulative XP thresholds.
pub fn level_from_xp_with_profile(xp: u32, profile: &RuleProfile) -> u8 {
    profile
        .xp_thresholds
        .iter()
        .enumerate()
        .rev()
        .find_map(|(index, &need)| (xp >= need).then_some((index + 1) as u8))
        .unwrap_or(1)
        .min(profile.max_level)
}

/// Board unit capacity equals player level in MVP.
pub fn board_cap_for_level(level: u8) -> u8 {
    level.clamp(1, MAX_LEVEL)
}

/// Board capacity selected from the profile's level-indexed capacity table.
pub fn board_cap_for_level_with_profile(level: u8, profile: &RuleProfile) -> u8 {
    let index = usize::from(level.clamp(1, profile.max_level) - 1);
    profile
        .board_capacity_by_level
        .get(index)
        .copied()
        .unwrap_or(profile.max_level)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interest_table() {
        assert_eq!(interest(-5), 0);
        assert_eq!(interest(0), 0);
        assert_eq!(interest(9), 0);
        assert_eq!(interest(10), 1);
        assert_eq!(interest(49), 4);
        assert_eq!(interest(50), 5);
        assert_eq!(interest(999), 5);
    }

    #[test]
    fn level_from_xp_edges() {
        assert_eq!(level_from_xp(0), 1);
        assert_eq!(level_from_xp(1), 1);
        assert_eq!(level_from_xp(2), 2);
        assert_eq!(level_from_xp(5), 2);
        assert_eq!(level_from_xp(6), 3);
        assert_eq!(level_from_xp(100), 9);
        assert_eq!(level_from_xp(10_000), 9);
    }

    #[test]
    fn board_cap_equals_level() {
        assert_eq!(board_cap_for_level(1), 1);
        assert_eq!(board_cap_for_level(5), 5);
        assert_eq!(board_cap_for_level(9), 9);
    }

    #[test]
    fn streak_bonus_table() {
        assert_eq!(streak_bonus(0), 0);
        assert_eq!(streak_bonus(1), 0);
        assert_eq!(streak_bonus(2), 1);
        assert_eq!(streak_bonus(3), 1);
        assert_eq!(streak_bonus(4), 2);
        assert_eq!(streak_bonus(5), 3);
        assert_eq!(streak_bonus(10), 3);
    }
}
