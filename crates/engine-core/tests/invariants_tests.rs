use engine_core::command::Command;
use engine_core::economy::board_cap_for_level;
use engine_core::match_state::{CoreError, Match};
use engine_core::plugin::{Manifest, PluginData, UnitDef, UnitStats, ValidatedPlugin};
use engine_core::shop::{buy, ShopError, BENCH_CAPACITY};
use engine_core::{DefId, PlayerEconomy, Rng, ShopState, UnitPool};

fn plugin() -> ValidatedPlugin {
    let unit = UnitDef {
        id: DefId::new("unit"),
        name: "Unit".into(),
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
    };
    ValidatedPlugin::from_data(PluginData {
        manifest: Manifest {
            id: "invariants".into(),
            name: "Invariants".into(),
            version: "1.0.0".into(),
            api_version: "1.0.0".into(),
            description: None,
        },
        units: vec![unit],
        traits: vec![],
        abilities: vec![],
    })
    .expect("test plugin validates")
}

#[test]
fn board_and_bench_capacities_are_enforced_without_partial_mutation() {
    assert_eq!(board_cap_for_level(1), 1);
    assert_eq!(BENCH_CAPACITY, 9);

    let mut pool = UnitPool::new(&plugin());
    let mut rng = Rng::new(7);
    let mut shop = ShopState::empty();
    let mut player = PlayerEconomy::with_gold(100);
    engine_core::refresh_shop(&mut shop, &mut pool, &mut rng, 1);
    for _ in 0..BENCH_CAPACITY {
        let index = shop.slots.iter().position(Option::is_some).unwrap();
        buy(&mut player, &mut shop, index).unwrap();
        engine_core::refresh_shop(&mut shop, &mut pool, &mut rng, 1);
    }
    let index = shop.slots.iter().position(Option::is_some).unwrap();
    let before = (player.gold, player.bench.len(), shop.slots[index].clone());
    assert_eq!(
        buy(&mut player, &mut shop, index),
        Err(ShopError::BenchFull)
    );
    assert_eq!(
        (player.gold, player.bench.len(), shop.slots[index].clone()),
        before
    );
}

#[test]
fn match_rejects_illegal_placement_with_stable_errors_and_nonnegative_state() {
    let mut m = Match::new(plugin(), 42);
    assert_eq!(
        m.apply(9, Command::EndShopPhase),
        Err(CoreError::InvalidPlayer)
    );
    assert_eq!(
        m.apply(
            0,
            Command::PlaceUnit {
                unit_instance_id: 999,
                cell: (0, 0)
            }
        ),
        Err(CoreError::UnitNotFound)
    );
    assert_eq!(
        m.apply(
            0,
            Command::PlaceUnit {
                unit_instance_id: 999,
                cell: (9, 9)
            }
        ),
        Err(CoreError::InvalidCell)
    );
    let snapshot = m.snapshot();
    for player in snapshot.players {
        assert!(player.hp >= 0);
        assert!(player.gold >= 0);
        assert!(player.board.len() <= board_cap_for_level(player.level) as usize);
        assert!(player.bench.len() <= BENCH_CAPACITY);
    }
}

#[test]
fn economy_constructor_clamps_negative_gold() {
    assert_eq!(PlayerEconomy::with_gold(-10).gold, 0);
}

#[test]
fn match_enforces_board_capacity_at_level_one() {
    let mut m = Match::new(plugin(), 42);
    m.apply(0, Command::BuyUnit { shop_index: 0 }).unwrap();
    m.apply(0, Command::BuyUnit { shop_index: 1 }).unwrap();
    m.apply(
        0,
        Command::PlaceUnit {
            unit_instance_id: 1,
            cell: (0, 0),
        },
    )
    .unwrap();
    assert_eq!(
        m.apply(
            0,
            Command::PlaceUnit {
                unit_instance_id: 2,
                cell: (1, 0),
            },
        ),
        Err(CoreError::BoardFull)
    );
}

#[test]
fn pool_return_is_bounded_and_rng_zero_range_is_safe() {
    let unit = UnitDef {
        id: DefId::new("bounded"),
        name: "Bounded".into(),
        cost: 1,
        traits: vec![],
        ability_id: None,
        stats: UnitStats {
            hp: 1,
            atk: 1,
            armor: 0,
            mr: 0,
            range: 1,
            attack_speed_milli: 1000,
        },
    };
    let mut pool = UnitPool::from_units(&[unit]);
    pool.return_unit("bounded");
    assert_eq!(pool.remaining("bounded"), 30);
    let mut rng = Rng::new(1);
    assert_eq!(rng.gen_range_u64(0), 0);
}
