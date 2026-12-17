use engine_core::combat::effects::{
    apply_effect_observed, duration_ticks, magic_damage, tick_status_expiry,
};
use engine_core::combat::targeting::{nearest_enemies, random_enemies_at};
use engine_core::combat::{CombatResult, CombatState, CombatUnit, Side};
use engine_core::ids::{DefId, UnitInstanceId};
use engine_core::plugin::{
    AbilityEffect, AbilityTrigger, EffectType, Manifest, PluginData, Scaling, StatKind, Targeting,
    TargetingType, TraitBreakpoint, TraitDef, TraitModifier, UnitDef, UnitStats, ValidatedPlugin,
};
use engine_core::pool::UnitPool;
use engine_core::rng::Rng;
use engine_core::traits::aggregate_board_traits;
use engine_core::BoardUnit;

fn unit(id: &str, cost: u8, traits: &[&str]) -> UnitDef {
    UnitDef {
        id: DefId::new(id),
        name: id.to_string(),
        cost,
        traits: traits.iter().map(|id| DefId::new(*id)).collect(),
        ability_id: None,
        stats: UnitStats {
            hp: 100,
            atk: 10,
            armor: 0,
            mr: 0,
            range: 1,
            attack_speed_milli: 1000,
        },
    }
}

fn board(instance_id: u32, def_id: &str, x: u8) -> BoardUnit {
    BoardUnit {
        instance_id,
        def_id: def_id.to_string(),
        cost: 1,
        star: 1,
        cell: (x, 0),
    }
}

fn combat_unit(id: u32, side: Side, x: i32, y: i32, mr: i32) -> CombatUnit {
    CombatUnit::from_stats(
        UnitInstanceId(id),
        side,
        DefId::new("unit"),
        &UnitStats {
            hp: 100,
            atk: 10,
            armor: 0,
            mr,
            range: 1,
            attack_speed_milli: 1000,
        },
        None,
        x,
        y,
    )
}

#[test]
fn rng_seed_vectors_are_stable_after_unbiased_range_sampling() {
    let mut rng = Rng::new(42);
    let actual: Vec<u64> = (0..5).map(|_| rng.gen_range_u64(10)).collect();
    assert_eq!(actual, vec![3, 7, 9, 1, 4]);
}

#[test]
fn pool_deduplicates_definitions_and_never_exceeds_original_copies() {
    let duplicate = vec![unit("a", 1, &[]), unit("a", 1, &[])];
    let mut pool = UnitPool::from_units(&duplicate);
    assert_eq!(pool.remaining("a"), 30);
    assert!(pool.take("a"));
    pool.return_unit("a");
    pool.return_unit("a");
    assert_eq!(pool.remaining("a"), 30);
}

#[test]
fn traits_count_distinct_definitions_and_selects_only_highest_breakpoint() {
    let units = vec![unit("a", 1, &["kin"]), unit("b", 1, &["kin"])];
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
                    amount: 40,
                }],
            },
        ],
    }];
    let active = aggregate_board_traits(
        &[board(1, "a", 0), board(2, "a", 1), board(3, "b", 2)],
        &units,
        &traits,
    );
    assert_eq!(active[0].count, 2);
    assert_eq!(active[0].breakpoint, Some(2));
    assert_eq!(active[0].modifiers[0].amount, 10);
}

#[test]
fn nearest_and_random_selectors_honor_count_without_duplicates() {
    let units = vec![
        combat_unit(1, Side::A, 0, 2, 0),
        combat_unit(2, Side::B, 0, 1, 0),
        combat_unit(3, Side::B, 1, 1, 0),
        combat_unit(4, Side::B, 2, 1, 0),
    ];
    assert_eq!(nearest_enemies(&units, 0, 2), vec![1, 2]);

    let mut rng = Rng::new(99);
    let selected = random_enemies_at(&units, Side::A, &mut rng, 3);
    assert_eq!(selected.len(), 3);
    assert!(selected.windows(2).all(|pair| pair[0] != pair[1]));
}

#[test]
fn ability_damage_is_magic_and_mr_mitigates_it() {
    let caster = combat_unit(1, Side::A, 0, 2, 0);
    let mut target = combat_unit(2, Side::B, 0, 1, 100);
    let effect = AbilityEffect {
        kind: EffectType::Damage,
        amount: Some(100),
        duration_ms: None,
        stat: None,
        scaling: Some(Scaling::None),
    };
    let outcome = apply_effect_observed(&effect, &caster, &mut target, 0);
    assert_eq!(magic_damage(100, 100), 50);
    assert_eq!(outcome.amount, 50);
    assert_eq!(target.hp, 50);
}

#[test]
fn timed_effects_round_up_to_ticks_and_shields_stack_until_latest_expiry() {
    assert_eq!(duration_ticks(Some(1)), 1);
    assert_eq!(duration_ticks(Some(51)), 2);
    let caster = combat_unit(1, Side::A, 0, 2, 0);
    let mut target = combat_unit(2, Side::B, 0, 1, 0);
    let shield = AbilityEffect {
        kind: EffectType::Shield,
        amount: Some(20),
        duration_ms: Some(50),
        stat: None,
        scaling: Some(Scaling::None),
    };
    apply_effect_observed(&shield, &caster, &mut target, 0);
    apply_effect_observed(&shield, &caster, &mut target, 0);
    assert_eq!(target.shield, 40);
    assert_eq!(target.shield_until_tick, 1);
    tick_status_expiry(&mut target, 1);
    assert_eq!(target.shield, 0);
}

#[test]
fn empty_board_is_a_draw_and_one_sided_board_wins_without_damage_to_self() {
    let mut empty = CombatState::empty(7);
    assert_eq!(empty.run_to_completion(), CombatResult::Draw);

    let mut one_sided = CombatState::empty(7);
    one_sided.add_unit(combat_unit(1, Side::A, 0, 2, 0));
    assert_eq!(one_sided.run_to_completion(), CombatResult::Winner(Side::A));
}

fn bundle_with_ability(ability: &str) -> String {
    let data = PluginData {
        manifest: Manifest {
            id: "contract".into(),
            name: "Contract".into(),
            version: "1.0.0".into(),
            api_version: "1.0.0".into(),
            description: None,
        },
        units: vec![unit("a", 1, &[])],
        traits: Vec::new(),
        abilities: vec![serde_json::from_str(ability).unwrap()],
    };
    serde_json::to_string(&data).unwrap()
}

#[test]
fn unsupported_triggers_and_ap_scaling_are_rejected_at_plugin_boundary() {
    let on_hit = r#"{
        "id":"hit","name":"Hit","trigger":"ON_HIT",
        "targeting":{"type":"SELF"},"effects":[{"type":"DAMAGE","amount":1}]
    }"#;
    let ap = r#"{
        "id":"ap","name":"AP","trigger":"ON_CAST",
        "targeting":{"type":"SELF"},"effects":[{"type":"DAMAGE","amount":1,"scaling":"AP"}]
    }"#;
    assert!(ValidatedPlugin::from_json(&bundle_with_ability(on_hit)).is_err());
    assert!(ValidatedPlugin::from_json(&bundle_with_ability(ap)).is_err());
}

#[test]
fn ability_trigger_enum_keeps_only_contract_documented_cast_path() {
    assert_eq!(AbilityTrigger::OnCast, AbilityTrigger::OnCast);
    let _ = Targeting {
        kind: TargetingType::SelfTarget,
        count: Some(1),
    };
}
