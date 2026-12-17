//! Integration coverage for the portable replay format.

use engine_core::ids::DefId;
use engine_core::plugin::{Manifest, PluginData, UnitDef, UnitStats, ValidatedPlugin};
use engine_core::replay::{
    replay_match_with_mod_hash, run_commands, run_replay, run_replay_with_mod_hash, Replay,
    ReplayError, ReplayMatchMode, MAX_REPLAY_COMMANDS, MAX_REPLAY_JSON_BYTES, REPLAY_API_VERSION,
    REPLAY_SCHEMA_VERSION,
};
use engine_core::rules::{rule_profile, ABU_LEGACY_V1_ID};
use engine_core::{Command, Match, MatchConfig};

const TEST_HASH: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn tiny_plugin() -> ValidatedPlugin {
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
                hp: 100,
                atk: 20,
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

fn plugin_hash(plugin: &ValidatedPlugin) -> String {
    plugin
        .mod_hash()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[test]
fn json_roundtrip_preserves_metadata_and_command_order() {
    let mut replay = Replay::new_with_metadata(
        123,
        TEST_HASH,
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    );
    replay.push(0, Command::BuyExp);
    replay.push(0, Command::EndShopPhase);
    replay = replay
        .with_final_state_hash("123456789")
        .with_created_at("2026-09-03T12:00:00Z");

    let encoded = replay.to_json().unwrap();
    let decoded = Replay::from_json(&encoded).unwrap();

    assert_eq!(decoded, replay);
    assert!(encoded.contains("\"schema_version\""));
    assert!(encoded.contains("\"mod_hash\""));
    assert!(encoded.contains("\"seed\": \"123\""));
    assert!(!encoded.contains("\"mod_id\""));
    assert_eq!(decoded.schema_version, REPLAY_SCHEMA_VERSION);
    assert_eq!(decoded.mod_hash, TEST_HASH);
    assert_eq!(decoded.engine_version, engine_core::engine_version());
    assert_eq!(decoded.api_version, REPLAY_API_VERSION);
    assert_eq!(decoded.final_state_hash.as_deref(), Some("123456789"));
    assert_eq!(decoded.created_at.as_deref(), Some("2026-09-03T12:00:00Z"));
    assert_eq!(decoded.commands[0].command, Command::BuyExp);
    assert_eq!(decoded.commands[1].command, Command::EndShopPhase);
}

#[test]
fn import_rejects_an_unknown_schema_version() {
    let error = Replay::from_json(
        r#"{
            "schema_version": 99,
            "mod_hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "engine_version": "0.1.0",
            "api_version": "1.0.0",
            "seed": 1,
            "commands": []
        }"#,
    )
    .unwrap_err();

    assert!(matches!(
        error,
        ReplayError::UnsupportedSchemaVersion { .. }
    ));
}

#[test]
fn schema_one_requires_a_final_state_hash() {
    let error = Replay::from_json(
        r#"{
            "schema_version": 1,
            "mod_hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "engine_version": "0.1.0",
            "api_version": "1.0.0",
            "seed": "1",
            "commands": []
        }"#,
    )
    .unwrap_err();

    assert!(matches!(error, ReplayError::MissingFinalStateHash));
}

#[test]
fn schema_one_requires_engine_and_api_versions() {
    for field in ["engine_version", "api_version"] {
        let json = format!(
            r#"{{"schema_version":1,"mod_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","engine_version":"0.1.0","api_version":"1.0.0","seed":"1","commands":[],"final_state_hash":"0"}}"#
        )
        .replace(&format!("\"{field}\":\"{}\",", if field == "engine_version" { "0.1.0" } else { "1.0.0" }), "");
        let error = Replay::from_json(&json).unwrap_err();
        assert!(matches!(
            (field, error),
            ("engine_version", ReplayError::MissingEngineVersion)
                | ("api_version", ReplayError::MissingApiVersion)
        ));
    }
}

#[test]
fn legacy_in_memory_constructor_cannot_emit_portable_json() {
    let error = Replay::new(7, "t").to_json().unwrap_err();
    assert!(matches!(error, ReplayError::LegacyReplayCannotSerialize));
}

#[test]
fn schema_one_rejects_a_numeric_seed() {
    let error = Replay::from_json(
        r#"{
            "schema_version": 1,
            "mod_hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "engine_version": "0.1.0",
            "api_version": "1.0.0",
            "seed": 1,
            "commands": [],
            "final_state_hash": "0"
        }"#,
    )
    .unwrap_err();

    assert!(matches!(error, ReplayError::InvalidSeed(_)));
}

#[test]
fn schema_one_rejects_a_malformed_pack_hash() {
    let error = Replay::from_json(
        r#"{
            "schema_version": 1,
            "mod_hash": "not-a-hash",
            "engine_version": "0.1.0",
            "api_version": "1.0.0",
            "seed": "1",
            "commands": [],
            "final_state_hash": "0"
        }"#,
    )
    .unwrap_err();

    assert!(matches!(error, ReplayError::InvalidModHash { .. }));
}

#[test]
fn legacy_numeric_seed_is_accepted_only_without_schema_one() {
    let replay = Replay::from_json(
        r#"{
            "seed": 7,
            "mod_id": "t",
            "commands": []
        }"#,
    )
    .unwrap();

    assert_eq!(replay.schema_version, 0);
    assert_eq!(replay.seed, 7);
}

#[test]
fn import_rejects_an_incompatible_api_version() {
    let error = Replay::from_json(
        r#"{
            "schema_version": 1,
            "mod_hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "engine_version": "0.1.0",
            "api_version": "9.0.0",
            "seed": "1",
            "commands": []
        }"#,
    )
    .unwrap_err();

    assert!(matches!(error, ReplayError::IncompatibleApiVersion { .. }));
}

#[test]
fn import_rejects_an_incompatible_engine_version() {
    let error = Replay::from_json(
        r#"{
            "schema_version": 1,
            "mod_hash": "t",
            "engine_version": "99.0.0",
            "api_version": "1.0.0",
            "seed": "1",
            "commands": []
        }"#,
    )
    .unwrap_err();

    assert!(matches!(
        error,
        ReplayError::IncompatibleEngineVersion { .. }
    ));
}

#[test]
fn replay_hash_matches_the_same_direct_command_sequence() {
    let plugin = tiny_plugin();
    let mut replay = Replay::new(99, "t");
    replay.push(0, Command::EndShopPhase);
    replay.push(0, Command::EndShopPhase);
    let commands = replay
        .commands
        .iter()
        .map(|input| (input.player_id, input.command.clone()))
        .collect::<Vec<_>>();

    assert_eq!(
        run_replay(plugin.clone(), &replay).unwrap(),
        run_commands(plugin, replay.seed, &commands).unwrap()
    );
}

#[test]
fn execute_rejects_a_mod_hash_that_does_not_match_the_loaded_pack() {
    let replay = Replay::new(99, "declared-hash");
    let error = run_replay_with_mod_hash(tiny_plugin(), &replay, "actual-hash").unwrap_err();

    assert!(matches!(error, ReplayError::ModHashMismatch { .. }));
}

#[test]
fn execute_accepts_a_matching_resolved_mod_hash() {
    let replay = Replay::new(99, "actual-hash");
    let result = run_replay_with_mod_hash(tiny_plugin(), &replay, "actual-hash");

    assert!(result.is_ok());
}

#[test]
fn replay_execution_checks_the_declared_final_state_hash() {
    let plugin = tiny_plugin();
    let mut replay = Replay::new(99, "t");
    replay.push(0, Command::EndShopPhase);
    let actual = run_replay(plugin.clone(), &replay).unwrap();
    let replay = replay
        .with_final_state_hash(actual.to_string())
        .with_created_at("not-used-by-execution");

    assert_eq!(run_replay(plugin.clone(), &replay).unwrap(), actual);
    assert_eq!(run_replay(plugin, &replay).unwrap(), actual);
}

#[test]
fn replay_execution_rejects_a_wrong_final_state_hash() {
    let mut replay = Replay::new(99, "t");
    replay.push(0, Command::EndShopPhase);
    let replay = replay.with_final_state_hash("0");

    let error = run_replay(tiny_plugin(), &replay).unwrap_err();

    assert!(matches!(error, ReplayError::FinalStateHashMismatch { .. }));
}

#[test]
fn schema_one_replay_keeps_the_committed_state_hash_contract() {
    let plugin = tiny_plugin();
    let plugin_hash = plugin_hash(&plugin);
    let mut replay = Replay::new_with_metadata(
        99,
        plugin_hash.clone(),
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    );
    replay.schema_version = 1;
    replay.push(0, Command::Reroll);
    let replay = replay.with_final_state_hash("0");

    let historical_hash = match run_replay_with_mod_hash(plugin.clone(), &replay, &plugin_hash) {
        Err(ReplayError::FinalStateHashMismatch { actual, .. }) => actual,
        other => panic!("expected the stored hash to be checked, got {other:?}"),
    };
    let current_hash = run_commands(plugin, 99, &[(0, Command::Reroll)]).unwrap();

    assert_eq!(
        historical_hash, "12693880080498495652",
        "schema 1 hash must remain byte-for-byte compatible with the committed contract"
    );
    assert_ne!(
        historical_hash,
        current_hash.to_string(),
        "schema 1 must preserve the committed hash algorithm instead of adopting new fields"
    );
}

#[test]
fn replay_final_hash_covers_automatic_upgrade_state() {
    let plugin = tiny_plugin();
    let mut replay = Replay::new(7, "t");
    replay.push(0, Command::BuyUnit { shop_index: 0 });
    replay.push(0, Command::BuyUnit { shop_index: 1 });
    replay.push(0, Command::BuyUnit { shop_index: 2 });

    let actual = run_replay(plugin.clone(), &replay).unwrap();
    let checked = replay.with_final_state_hash(actual.to_string());

    assert_eq!(run_replay(plugin, &checked).unwrap(), actual);
}

#[test]
fn legacy_run_api_rejects_schema_one_semantic_hash() {
    let replay = Replay::new_with_metadata(
        99,
        TEST_HASH,
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    )
    .with_final_state_hash("0");

    let error = run_replay(tiny_plugin(), &replay).unwrap_err();

    assert!(matches!(error, ReplayError::LegacyRunRequiresSchemaZero));
}

#[test]
fn checked_replay_helper_returns_the_already_executed_match() {
    let plugin = tiny_plugin();
    let plugin_hash = plugin_hash(&plugin);
    let commands = [(0u8, Command::EndShopPhase)];
    let final_hash = run_commands(plugin.clone(), 99, &commands).unwrap();
    let mut replay = Replay::new_with_metadata(
        99,
        plugin_hash.clone(),
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    );
    replay.push(0, Command::EndShopPhase);
    let replay = replay.with_final_state_hash(final_hash.to_string());

    let executed = replay_match_with_mod_hash(plugin, &replay, &plugin_hash).unwrap();

    assert_eq!(executed.state_hash(), final_hash);
}

#[test]
fn two_human_replay_reconstructs_the_same_authoritative_match() {
    let plugin = tiny_plugin();
    let plugin_hash = plugin_hash(&plugin);
    let mut direct = Match::with_config(plugin.clone(), 99, MatchConfig::two_player());
    direct.apply(0, Command::Reroll).unwrap();
    direct.apply(1, Command::Reroll).unwrap();
    let final_hash = direct.state_hash();

    let mut replay = Replay::new_with_metadata(
        99,
        plugin_hash.clone(),
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    )
    .with_match_mode(ReplayMatchMode::TwoHuman);
    replay.push(0, Command::Reroll);
    replay.push(1, Command::Reroll);
    let replay = replay.with_final_state_hash(final_hash.to_string());

    assert_eq!(
        run_replay_with_mod_hash(plugin, &replay, &plugin_hash).unwrap(),
        final_hash
    );
    let json = replay.to_json().unwrap();
    assert!(json.contains("\"match_mode\": \"two_human\""));
    assert_eq!(Replay::from_json(&json).unwrap(), replay);
}

#[test]
fn schema_one_execution_rejects_a_hash_not_owned_by_the_loaded_plugin() {
    let plugin = tiny_plugin();
    let replay = Replay::new_with_metadata(
        99,
        TEST_HASH,
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    )
    .with_final_state_hash("0");

    let error = match replay_match_with_mod_hash(plugin, &replay, TEST_HASH) {
        Ok(_) => panic!("mismatched plugin hash must be rejected"),
        Err(error) => error,
    };

    assert!(matches!(error, ReplayError::ModHashMismatch { .. }));
}

#[test]
fn replay_json_size_is_rejected_before_parsing() {
    let oversized = "{".repeat(MAX_REPLAY_JSON_BYTES + 1);

    let error = Replay::from_json(&oversized).unwrap_err();

    assert!(matches!(error, ReplayError::ReplayTooLarge { .. }));
}

#[test]
fn generic_replay_deserialization_requires_the_bounded_import_path() {
    let error = serde_json::from_str::<Replay>(
        r#"{"schema_version":1,"mod_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","engine_version":"0.1.0","api_version":"1.0.0","seed":"7","commands":[],"final_state_hash":"0"}"#,
    )
    .unwrap_err();

    assert!(error.to_string().contains("Replay::from_json"));
}

#[test]
fn replay_command_count_is_bounded() {
    let command = r#"{"player_id":0,"command":{"type":"reroll"}}"#;
    let commands = std::iter::repeat_n(command, MAX_REPLAY_COMMANDS + 1)
        .collect::<Vec<_>>()
        .join(",");
    let json = format!(r#"{{"seed":7,"mod_id":"t","commands":[{commands}]}}"#);

    let error = Replay::from_json(&json).unwrap_err();

    assert!(matches!(error, ReplayError::TooManyCommands { .. }));
}

#[test]
fn import_rejects_conflicting_mod_hash_aliases() {
    let error = Replay::from_json(
        r#"{
            "schema_version": 1,
            "mod_hash": "new-hash",
            "mod_id": "old-id",
            "engine_version": "0.1.0",
            "api_version": "1.0.0",
            "seed": "1",
            "commands": []
        }"#,
    )
    .unwrap_err();

    assert!(matches!(error, ReplayError::ModHashMismatch { .. }));
}

#[test]
fn legacy_mod_id_payload_imports_with_current_metadata() {
    let replay = Replay::from_json(
        r#"{
            "seed": 7,
            "mod_id": "t",
            "commands": []
        }"#,
    )
    .unwrap();

    assert_eq!(replay.schema_version, 0);
    assert_eq!(replay.mod_hash, "t");
    assert_eq!(replay.api_version, REPLAY_API_VERSION);
}

#[test]
fn malformed_json_is_rejected() {
    let error = Replay::from_json("{not replay json}").unwrap_err();
    assert!(error.is_syntax());
}

#[test]
fn replay_import_rejects_unknown_duplicate_and_trailing_envelope_data() {
    let base = format!(
        r#"{{"schema_version":1,"mod_hash":"{TEST_HASH}","engine_version":"0.1.0","api_version":"1.0.0","seed":"7","commands":[],"final_state_hash":"0"}}"#
    );
    for json in [
        base.replacen("}", ",\"unexpected\":true}", 1),
        base.replacen("\"seed\":\"7\"", "\"seed\":\"7\",\"seed\":\"8\"", 1),
        format!("{base} {{}}"),
    ] {
        assert!(matches!(
            Replay::from_json(&json),
            Err(ReplayError::Json(_))
        ));
    }
}

#[test]
fn imported_schema_zero_fixture_keeps_its_legacy_hash() {
    const FIXTURE: &str = r#"{"mod_id":"t","seed":99,"commands":[]}"#;
    let plugin = tiny_plugin();
    let replay = Replay::from_json(FIXTURE).expect("historical schema-0 fixture imports");
    assert_eq!(replay.schema_version, 0);
    assert_eq!(
        run_replay(plugin, &replay).unwrap(),
        6_862_857_058_990_820_355
    );
}

#[test]
fn schema_three_binds_profile_and_replays_deterministically() {
    let plugin = tiny_plugin();
    let hash = plugin_hash(&plugin);
    let profile = rule_profile(ABU_LEGACY_V1_ID).unwrap();
    let mut replay = Replay::new_with_metadata(
        99,
        hash.clone(),
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    )
    .with_rule_profile(profile);
    replay.push(0, Command::EndShopPhase);
    let mut direct =
        Match::with_config_and_rule_profile(plugin.clone(), 99, MatchConfig::local(), profile);
    direct.apply(0, Command::EndShopPhase).unwrap();
    let first = direct.state_hash();
    let replay = replay.with_final_state_hash(first.to_string());
    assert_eq!(
        run_replay_with_mod_hash(plugin.clone(), &replay, &hash).unwrap(),
        first
    );

    let json = replay.to_json().unwrap();
    assert!(json.contains("\"schema_version\": 3"));
    assert!(json.contains("\"profile_id\": \"abu-legacy-v1\""));
    assert!(json.contains(&format!(
        "\"profile_digest\": \"{}\"",
        profile.canonical_digest()
    )));
    assert_eq!(Replay::from_json(&json).unwrap(), replay);

    let mut direct_legacy = Match::new(plugin.clone(), 99);
    direct_legacy.apply(0, Command::EndShopPhase).unwrap();
    let legacy_hash = direct_legacy.state_hash();
    let legacy = Replay::new_with_metadata(
        99,
        hash.clone(),
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    );
    let mut legacy = legacy;
    legacy.push(0, Command::EndShopPhase);
    assert_eq!(
        run_replay_with_mod_hash(
            plugin,
            &legacy.with_final_state_hash(legacy_hash.to_string()),
            &hash
        )
        .unwrap(),
        legacy_hash
    );
    assert_ne!(
        legacy_hash, first,
        "schema 3 state hash must include the profile digest"
    );
}

#[test]
fn schema_three_import_rejects_missing_unknown_and_tampered_profiles() {
    let profile = rule_profile(ABU_LEGACY_V1_ID).unwrap();
    let replay = Replay::new_with_metadata(
        99,
        TEST_HASH,
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    )
    .with_rule_profile(profile)
    .with_final_state_hash("0");
    let json = replay.to_json().unwrap();

    let missing_id = json.replace(&format!("\"profile_id\": \"{ABU_LEGACY_V1_ID}\",\n"), "");
    assert!(matches!(
        Replay::from_json(&missing_id),
        Err(ReplayError::SchemaThreeRequiresProfile)
    ));
    let unknown = json.replace(ABU_LEGACY_V1_ID, "abu-unknown-v1");
    assert!(matches!(
        Replay::from_json(&unknown),
        Err(ReplayError::UnknownRuleProfile { .. })
    ));
    let tampered = json.replacen("profile_digest\": \"", "profile_digest\": \"0", 1);
    assert!(matches!(
        Replay::from_json(&tampered),
        Err(ReplayError::RuleProfileDigestMismatch { .. })
    ));
}

#[test]
fn schema_three_eight_player_replay_imports_and_plays_deterministically() {
    let plugin = tiny_plugin();
    let hash = plugin_hash(&plugin);
    let profile = rule_profile(ABU_LEGACY_V1_ID).unwrap();
    let mode = ReplayMatchMode::EightPlayerPublic;

    // Profile and seat-mode builder order must both preserve schema 3.
    let base = Replay::new_with_metadata(
        99,
        hash.clone(),
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    );
    let by_mode_then_profile = base
        .clone()
        .with_match_mode(mode)
        .with_rule_profile(profile);
    let by_profile_then_mode = base.with_rule_profile(profile).with_match_mode(mode);
    assert_eq!(by_mode_then_profile.schema_version, 3);
    assert_eq!(by_profile_then_mode.schema_version, 3);
    assert_eq!(by_mode_then_profile, by_profile_then_mode);

    let mut direct = Match::new_eight_player_with_seats_and_rule_profile(
        plugin.clone(),
        99,
        [engine_core::SeatKind::Human; engine_core::EIGHT_PLAYER_SEATS],
        profile,
    );
    direct.apply(7, Command::Reroll).unwrap();
    let final_hash = direct.state_hash();

    let mut replay = by_mode_then_profile;
    replay.push(7, Command::Reroll);
    let replay = replay.with_final_state_hash(final_hash.to_string());
    let encoded = replay.to_json().unwrap();
    let imported = Replay::from_json(&encoded).expect("schema-3 eight-seat replay imports");
    assert_eq!(imported, replay);
    assert_eq!(
        run_replay_with_mod_hash(plugin.clone(), &imported, &hash).unwrap(),
        final_hash
    );
    assert_eq!(
        run_replay_with_mod_hash(plugin.clone(), &imported, &hash).unwrap(),
        final_hash
    );

    let tampered = encoded.replacen(&profile.canonical_digest(), &"0".repeat(64), 1);
    assert!(matches!(
        Replay::from_json(&tampered),
        Err(ReplayError::RuleProfileDigestMismatch { .. })
    ));

    // Eight-seat schema 2 retains its legacy mode and omits profile metadata.
    let legacy_v2 = Replay::new_with_metadata(
        99,
        hash.clone(),
        engine_core::engine_version(),
        REPLAY_API_VERSION,
    )
    .with_match_mode(mode)
    .with_final_state_hash(final_hash.to_string())
    .to_json()
    .unwrap();
    assert_eq!(
        legacy_v2,
        format!(
            "{{\n  \"schema_version\": 2,\n  \"mod_hash\": \"{hash}\",\n  \"engine_version\": \"{}\",\n  \"api_version\": \"{}\",\n  \"seed\": \"99\",\n  \"match_mode\": \"eight_player_public\",\n  \"commands\": [],\n  \"final_state_hash\": \"{final_hash}\"\n}}",
            engine_core::engine_version(),
            REPLAY_API_VERSION,
        )
    );
}
