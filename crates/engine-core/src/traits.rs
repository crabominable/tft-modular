//! Authoritative board trait resolution.
//!
//! Trait state is derived at the combat boundary from the canonical board,
//! unit definitions, and trait definitions. The client may present the same
//! information, but its presentation helpers are not used by the simulation.

use std::collections::{BTreeMap, BTreeSet};

use crate::combat::CombatUnit;
use crate::match_state::BoardUnit;
use crate::plugin::{StatKind, TraitDef, TraitModifier, UnitDef};

/// One trait's board-derived state at the combat boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveTrait {
    pub id: crate::ids::DefId,
    /// Number of distinct unit definitions on the board carrying this trait.
    pub count: u8,
    /// The highest active breakpoint, if any.
    pub breakpoint: Option<u8>,
    /// Modifiers from `breakpoint`; empty means the trait is inactive.
    pub modifiers: Vec<TraitModifier>,
}

impl ActiveTrait {
    pub fn is_active(&self) -> bool {
        self.breakpoint.is_some()
    }
}

/// Resolve traits from a board using stable definition and id ordering.
///
/// A unit definition contributes at most one stack even when multiple copies
/// are present. This matches the existing UI policy and avoids a client/core
/// disagreement while that product policy remains in force. Unknown board
/// definitions are ignored; they cannot grant rules effects.
pub fn aggregate_board_traits(
    board: &[BoardUnit],
    unit_defs: &[UnitDef],
    trait_defs: &[TraitDef],
) -> Vec<ActiveTrait> {
    let units_by_id: BTreeMap<&str, &UnitDef> = unit_defs
        .iter()
        .map(|unit| (unit.id.as_str(), unit))
        .collect();
    let distinct_defs: BTreeSet<&str> = board.iter().map(|unit| unit.def_id.as_str()).collect();
    let mut counts: BTreeMap<&str, u8> = BTreeMap::new();

    for def_id in distinct_defs {
        let Some(unit) = units_by_id.get(def_id) else {
            continue;
        };
        for trait_id in &unit.traits {
            let entry = counts.entry(trait_id.as_str()).or_default();
            *entry = entry.saturating_add(1);
        }
    }

    let mut defs: Vec<&TraitDef> = trait_defs.iter().collect();
    defs.sort_by(|a, b| a.id.as_str().cmp(b.id.as_str()));
    defs.into_iter()
        .filter_map(|def| {
            let count = counts.get(def.id.as_str()).copied().unwrap_or(0);
            if count == 0 {
                return None;
            }
            let breakpoint = def
                .breakpoints
                .iter()
                .filter(|bp| count >= bp.min_units)
                .max_by_key(|bp| bp.min_units);
            Some(ActiveTrait {
                id: def.id.clone(),
                count,
                breakpoint: breakpoint.map(|bp| bp.min_units),
                modifiers: breakpoint
                    .map(|bp| bp.modifiers.clone())
                    .unwrap_or_default(),
            })
        })
        .collect()
}

/// Apply passive modifiers to one combat unit at the combat spawn boundary.
///
/// Modifiers are additive, applied in sorted trait order, and become part of
/// the unit's base stats so later temporary ability effects cannot erase them.
pub fn apply_active_traits(
    unit: &mut CombatUnit,
    unit_def: &UnitDef,
    active_traits: &[ActiveTrait],
) {
    for active in active_traits {
        if !active.is_active() || !unit_def.traits.iter().any(|id| id == &active.id) {
            continue;
        }
        for modifier in &active.modifiers {
            apply_modifier(unit, modifier);
        }
    }
}

fn apply_modifier(unit: &mut CombatUnit, modifier: &TraitModifier) {
    match modifier.stat {
        StatKind::Hp => {
            unit.base_max_hp = unit.base_max_hp.saturating_add(modifier.amount).max(1);
            unit.max_hp = unit.max_hp.saturating_add(modifier.amount).max(0);
            unit.hp = unit
                .hp
                .saturating_add(modifier.amount)
                .clamp(0, unit.max_hp);
        }
        StatKind::Atk => {
            unit.base_atk = unit.base_atk.saturating_add(modifier.amount).max(0);
            unit.atk = unit.base_atk;
        }
        StatKind::Armor => {
            unit.base_armor = unit.base_armor.saturating_add(modifier.amount).max(0);
            unit.armor = unit.base_armor;
        }
        StatKind::Mr => {
            unit.base_mr = unit.base_mr.saturating_add(modifier.amount).max(0);
            unit.mr = unit.base_mr;
        }
    }
}
