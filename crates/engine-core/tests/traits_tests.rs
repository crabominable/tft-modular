use engine_core::combat::{CombatState, CombatUnit, Side};
use engine_core::ids::{DefId, UnitInstanceId};
use engine_core::plugin::{
    AbilityDef, AbilityEffect, AbilityTrigger, EffectType, Scaling, StatKind, Targeting,
    TargetingType, TraitBreakpoint, TraitDef, TraitModifier, UnitDef, UnitStats,
};
use engine_core::traits::{aggregate_board_traits, apply_active_traits};
use engine_core::BoardUnit;

fn unit(id: &str, traits: &[&str]) -> UnitDef {
    UnitDef {
        id: DefId::new(id),
        name: id.to_string(),
        cost: 1,
        traits: traits.iter().map(|id| DefId::new(*id)).collect(),
        ability_id: None,
        stats: UnitStats {
            hp: 100,
            atk: 10,
            armor: 5,
            mr: 7,
            range: 1,
            attack_speed_milli: 1000,
        },
    }
}

fn board(id: u32, def_id: &str, x: u8) -> BoardUnit {
    BoardUnit {
        instance_id: id,
        def_id: def_id.to_string(),
        cost: 1,
        star: 1,
        cell: (x, 0),
    }
}

fn trait_def(id: &str, min_units: u8, stat: StatKind, amount: i32) -> TraitDef {
    TraitDef {
        id: DefId::new(id),
        name: id.to_string(),
        breakpoints: vec![TraitBreakpoint {
            min_units,
            modifiers: vec![TraitModifier { stat, amount }],
        }],
    }
}

#[test]
fn board_trait_breakpoints_activate_and_deactivate_deterministically() {
    let units = vec![unit("a", &["kin"]), unit("b", &["kin"]), unit("c", &[])];
    let traits = vec![trait_def("kin", 2, StatKind::Atk, 15)];

    let inactive = aggregate_board_traits(&[board(1, "a", 0)], &units, &traits);
    assert_eq!(inactive[0].count, 1);
    assert!(!inactive[0].is_active());
    assert!(inactive[0].modifiers.is_empty());

    let active = aggregate_board_traits(&[board(1, "a", 0), board(2, "b", 1)], &units, &traits);
    assert_eq!(active[0].count, 2);
    assert!(active[0].is_active());
    assert_eq!(active[0].breakpoint, Some(2));
    assert_eq!(active[0].modifiers[0].amount, 15);

    let deactivated = aggregate_board_traits(&[board(2, "b", 1)], &units, &traits);
    assert!(!deactivated[0].is_active());
    assert!(deactivated[0].modifiers.is_empty());
}

#[test]
fn board_trait_counts_distinct_unit_defs_and_applies_only_matching_traits() {
    let units = vec![unit("a", &["kin"]), unit("b", &["kin"]), unit("c", &[])];
    let traits = vec![trait_def("kin", 2, StatKind::Hp, 40)];
    let active = aggregate_board_traits(
        &[board(1, "a", 0), board(2, "a", 1), board(3, "b", 2)],
        &units,
        &traits,
    );
    assert_eq!(
        active[0].count, 2,
        "duplicate copies do not create a new trait stack"
    );

    let mut matching = CombatUnit::from_def(UnitInstanceId(1), Side::A, &units[0], 0, 2);
    apply_active_traits(&mut matching, &units[0], &active);
    assert_eq!(matching.max_hp, 140);
    assert_eq!(matching.hp, 140);

    let mut unrelated = CombatUnit::from_def(UnitInstanceId(2), Side::A, &units[2], 1, 2);
    apply_active_traits(&mut unrelated, &units[2], &active);
    assert_eq!(unrelated.max_hp, 100);
}

#[test]
fn trait_resolution_order_is_independent_of_board_order() {
    let units = vec![unit("a", &["zeta"]), unit("b", &["alpha"]), unit("c", &[])];
    let traits = vec![
        trait_def("zeta", 1, StatKind::Armor, 2),
        trait_def("alpha", 1, StatKind::Mr, 3),
    ];
    let first = aggregate_board_traits(&[board(1, "a", 0), board(2, "b", 1)], &units, &traits);
    let second = aggregate_board_traits(&[board(2, "b", 1), board(1, "a", 0)], &units, &traits);
    assert_eq!(first, second);
    assert_eq!(first[0].id, DefId::new("alpha"));
}

#[test]
fn highest_breakpoint_replaces_lower_tier_modifiers() {
    let units = vec![
        unit("a", &["kin"]),
        unit("b", &["kin"]),
        unit("c", &["kin"]),
        unit("d", &["kin"]),
    ];
    let traits = vec![TraitDef {
        id: DefId::new("kin"),
        name: "Kin".into(),
        breakpoints: vec![
            TraitBreakpoint {
                min_units: 2,
                modifiers: vec![TraitModifier {
                    stat: StatKind::Atk,
                    amount: 10,
                }],
            },
            TraitBreakpoint {
                min_units: 4,
                modifiers: vec![TraitModifier {
                    stat: StatKind::Atk,
                    amount: 30,
                }],
            },
        ],
    }];
    let active = aggregate_board_traits(
        &[
            board(1, "a", 0),
            board(2, "b", 1),
            board(3, "c", 2),
            board(4, "d", 3),
        ],
        &units,
        &traits,
    );
    assert_eq!(active[0].breakpoint, Some(4));
    assert_eq!(active[0].modifiers[0].amount, 30);
}

#[test]
fn same_seed_reproduces_trait_modified_random_combat() {
    let caster_def = unit("caster", &["kin"]);
    let enemy_a = unit("enemy_a", &[]);
    let enemy_b = unit("enemy_b", &[]);
    let units = vec![caster_def.clone(), enemy_a.clone(), enemy_b.clone()];
    let traits = vec![trait_def("kin", 1, StatKind::Atk, 5)];
    let active = aggregate_board_traits(&[board(1, "caster", 0)], &units, &traits);
    let ability = AbilityDef {
        id: DefId::new("random_hit"),
        name: "Random Hit".into(),
        mana_cost: 10,
        trigger: AbilityTrigger::OnCast,
        targeting: Targeting {
            kind: TargetingType::RandomEnemy,
            count: Some(1),
        },
        effects: vec![AbilityEffect {
            kind: EffectType::Damage,
            amount: Some(3),
            duration_ms: None,
            stat: None,
            scaling: Some(Scaling::None),
        }],
    };

    let run = || {
        let mut combat = CombatState::new([ability.clone()], 99);
        let mut caster = CombatUnit::from_def(UnitInstanceId(1), Side::A, &caster_def, 0, 2);
        apply_active_traits(&mut caster, &caster_def, &active);
        combat.add_unit(caster);
        combat.add_unit(CombatUnit::from_def(
            UnitInstanceId(2),
            Side::B,
            &enemy_a,
            0,
            1,
        ));
        combat.add_unit(CombatUnit::from_def(
            UnitInstanceId(3),
            Side::B,
            &enemy_b,
            1,
            1,
        ));
        let result = combat.run_to_completion();
        let summary = combat
            .units
            .iter()
            .map(|unit| (unit.id, unit.hp, unit.atk, unit.max_hp))
            .collect::<Vec<_>>();
        (result, summary)
    };
    assert_eq!(run(), run());
}
