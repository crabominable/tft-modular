//! Contract tests for the JSON snapshot consumed by the client bridge.
//!
//! The repository supplies a project-local MSYS2 linker configuration for the
//! Windows GNU Rust target, so these assertions also run locally on Windows.

use engine_core::command::Command;
use engine_core::match_state::{Match, MatchSnapshot};
use engine_core::plugin::{PluginData, ValidatedPlugin};

fn reference_plugin() -> ValidatedPlugin {
    let manifest = include_str!("../../../mods/reference-mod/manifest.json");
    let source_units = [
        include_str!("../../../mods/reference-mod/units/ember_scout.json"),
        include_str!("../../../mods/reference-mod/units/stone_warden.json"),
        include_str!("../../../mods/reference-mod/units/mist_healer.json"),
    ];
    // The browser's collection loader removes presentation-only sprite
    // descriptors before sending gameplay data to the Rust engine.
    let units: Vec<String> = source_units
        .iter()
        .map(|source| {
            let mut unit: serde_json::Value =
                serde_json::from_str(source).expect("valid reference unit JSON");
            unit.as_object_mut()
                .expect("reference unit is an object")
                .remove("sprite");
            serde_json::to_string(&unit).expect("serialize gameplay unit")
        })
        .collect();
    let unit_refs: Vec<&str> = units.iter().map(String::as_str).collect();
    let traits = [
        include_str!("../../../mods/reference-mod/traits/emberkin.json"),
        include_str!("../../../mods/reference-mod/traits/bulwark.json"),
    ];
    let abilities = [
        include_str!("../../../mods/reference-mod/abilities/spark_cut.json"),
        include_str!("../../../mods/reference-mod/abilities/guard_pulse.json"),
        include_str!("../../../mods/reference-mod/abilities/mist_balm.json"),
    ];
    PluginData::from_json_files(manifest, &unit_refs, &traits, &abilities).expect("reference pack")
}

fn resolved_snapshot(seed: u64) -> MatchSnapshot {
    let mut game = Match::new(reference_plugin(), seed);
    let initial = game.snapshot();
    let shop_index = initial.players[0]
        .shop
        .iter()
        .position(Option::is_some)
        .expect("human shop should contain an offer");

    game.apply(
        0,
        Command::BuyUnit {
            shop_index: shop_index as u8,
        },
    )
    .expect("human should be able to buy the selected offer");

    let purchased_instance_id = game.snapshot().players[0]
        .bench
        .first()
        .expect("purchased unit should be on the bench")
        .instance_id;
    game.apply(
        0,
        Command::PlaceUnit {
            unit_instance_id: purchased_instance_id,
            cell: (0, 0),
        },
    )
    .expect("purchased unit should be placeable at the first cell");

    game.apply(0, Command::EndShopPhase)
        .expect("end shop should resolve combat");
    game.snapshot()
}

#[test]
fn combat_snapshot_json_round_trips_an_ordered_stable_event_stream() {
    let first = resolved_snapshot(42);
    let second = resolved_snapshot(42);

    assert!(!first.combat_events.is_empty());
    assert_eq!(
        first
            .last_combat_result
            .as_ref()
            .and_then(|result| result.winner_player),
        Some(1)
    );
    assert_eq!(first.combat_events, second.combat_events);
    assert_eq!(first.state_hash, second.state_hash);
    assert_eq!(
        first
            .combat_events
            .iter()
            .map(|event| event.sequence)
            .collect::<Vec<_>>(),
        (0..first.combat_events.len() as u32).collect::<Vec<_>>()
    );

    let encoded = serde_json::to_string(&first).expect("snapshot should serialize");
    assert!(encoded.contains("\"combat_events\""));
    assert!(encoded.contains("\"effect_type\""));
    let value = serde_json::from_str::<serde_json::Value>(&encoded).expect("snapshot value");
    assert_eq!(
        value
            .get("state_hash")
            .and_then(serde_json::Value::as_str)
            .expect("state hash should be a decimal string"),
        "12892260513277096141"
    );

    let decoded: MatchSnapshot = serde_json::from_str(&encoded).expect("snapshot should decode");
    assert_eq!(decoded, first);
}

#[test]
fn legacy_snapshot_without_combat_events_defaults_to_empty_stream() {
    let mut value = serde_json::to_value(resolved_snapshot(42)).expect("snapshot value");
    value
        .as_object_mut()
        .expect("snapshot object")
        .remove("combat_events");

    let decoded: MatchSnapshot = serde_json::from_value(value).expect("legacy snapshot");
    assert!(decoded.combat_events.is_empty());
}

#[test]
fn legacy_numeric_state_hash_deserializes_without_rounding_in_rust() {
    let mut value = serde_json::to_value(resolved_snapshot(42)).expect("snapshot value");
    value["state_hash"] = serde_json::json!(9_007_199_254_740_993u64);

    let decoded: MatchSnapshot = serde_json::from_value(value).expect("legacy snapshot");
    assert_eq!(decoded.state_hash, 9_007_199_254_740_993u64);
}

#[test]
fn legacy_board_units_without_stars_default_to_one_star() {
    let mut value = serde_json::to_value(resolved_snapshot(42)).expect("snapshot value");
    let board = value["players"][0]["board"]
        .as_array_mut()
        .expect("board array");
    assert!(!board.is_empty());
    board[0]
        .as_object_mut()
        .expect("board unit object")
        .remove("star");

    let decoded: MatchSnapshot = serde_json::from_value(value).expect("legacy snapshot");
    assert_eq!(decoded.players[0].board[0].star, 1);
}
