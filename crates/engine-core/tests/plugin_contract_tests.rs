//! Contract: the engine accepts only validated packs and every
//! creation/replay path requires the canonical mod hash identity.
//!
//! Vectors: valid hashed pack, missing hash, hash mismatch, malformed hash,
//! unvalidated fragments, and replay creation/execution bound to a hash.

use engine_core::{
    canonical_bundle_hash, engine_version, run_replay_with_mod_hash, Match, PluginData, Replay,
    ValidatedPlugin, REPLAY_API_VERSION,
};

fn bundle_without_hash() -> serde_json::Value {
    serde_json::json!({
        "manifest": {
            "id": "reference_embers",
            "name": "Ember Frontier",
            "version": "0.1.0",
            "api_version": "1.0.0"
        },
        "units": [{
            "id": "ember_scout",
            "name": "Ember Scout",
            "cost": 1,
            "traits": ["emberkin"],
            "ability_id": "spark_cut",
            "stats": {
                "hp": 500,
                "atk": 45,
                "range": 1,
                "attack_speed_milli": 700
            }
        }],
        "traits": [{
            "id": "emberkin",
            "name": "Emberkin",
            "breakpoints": [{
                "min_units": 2,
                "modifiers": [{"stat": "atk", "amount": 15}]
            }]
        }],
        "abilities": [{
            "id": "spark_cut",
            "name": "Spark Cut",
            "trigger": "ON_CAST",
            "targeting": {"type": "NEAREST_ENEMY", "count": 1},
            "effects": [{"type": "DAMAGE", "amount": 120, "scaling": "ATK"}]
        }]
    })
}

fn bundle_with_art() -> serde_json::Value {
    let mut bundle = bundle_without_hash();
    bundle["units"][0]["art_url"] = serde_json::json!("assets/ember_scout.png");
    bundle["units"][0]["art"] = serde_json::json!({
        "file": "assets/ember_scout.png",
        "sha256": "0".repeat(64),
        "bytes": 128,
        "mime": "image/png",
        "width": 256,
        "height": 256
    });
    bundle
}

/// Same projection the client applies before crossing into WASM
/// (`prepareEnginePlugin`): drop presentation-only unit metadata.
fn strip_presentation(bundle: &serde_json::Value) -> serde_json::Value {
    let mut stripped = bundle.clone();
    if let Some(units) = stripped
        .get_mut("units")
        .and_then(serde_json::Value::as_array_mut)
    {
        for unit in units.iter_mut() {
            if let Some(map) = unit.as_object_mut() {
                map.remove("art");
                map.remove("art_url");
            }
        }
    }
    stripped
}
fn bundle_json_and_hash() -> (String, String) {
    let bundle = serde_json::to_string(&bundle_without_hash()).unwrap();
    let hash = canonical_bundle_hash(&bundle).expect("valid bundle hashes");
    let mut stamped = bundle_without_hash();
    stamped["modHash"] = serde_json::Value::String(hash.clone());
    (serde_json::to_string(&stamped).unwrap(), hash)
}

#[test]
fn unknown_bundle_fields_and_oversized_ids_fail_before_match_creation() {
    let mut unknown = bundle_without_hash();
    unknown["unexpected"] = serde_json::json!(true);
    let unknown_error =
        ValidatedPlugin::from_json(&serde_json::to_string(&stamp_bundle(unknown)).unwrap())
            .expect_err("unknown bundle fields must be rejected before Match creation")
            .to_string();
    assert!(
        unknown_error.contains("unknown field"),
        "unexpected error: {unknown_error}"
    );

    let mut oversized = bundle_without_hash();
    oversized["manifest"]["id"] = serde_json::json!("a".repeat(65));
    let oversized_error =
        ValidatedPlugin::from_json(&serde_json::to_string(&stamp_bundle(oversized)).unwrap())
            .expect_err("oversized IDs must be rejected before Match creation")
            .to_string();
    assert!(
        oversized_error.contains("manifest.id"),
        "unexpected error: {oversized_error}"
    );
}

#[test]
fn match_accepts_only_opaque_validated_plugin_identity() {
    let (json, hash) = bundle_json_and_hash();
    let plugin = ValidatedPlugin::from_json(&json).expect("valid identity is checked");
    let live = Match::new(plugin, 123);
    assert_eq!(
        live.state_hash(),
        Match::new(
            ValidatedPlugin::from_json(&json).expect("same validated identity"),
            123,
        )
        .state_hash()
    );
    assert_eq!(hash.len(), 64);
}

#[test]
fn bundle_constructor_binds_the_expected_identity_before_match_creation() {
    let bundle = serde_json::to_string(&bundle_without_hash()).unwrap();
    let (_, hash) = bundle_json_and_hash();
    ValidatedPlugin::from_bundle_json(&bundle, &hash)
        .expect("expected canonical identity binds a bundle without a declaration");
    let error = ValidatedPlugin::from_bundle_json(&bundle, &"0".repeat(64))
        .expect_err("divergent expected identity must be rejected")
        .to_string();
    assert!(error.contains("mismatch"), "unexpected error: {error}");
}

fn stamp_bundle(mut bundle: serde_json::Value) -> serde_json::Value {
    // The malformed fixture may contain fields/ranges that the canonical hash
    // helper intentionally rejects. Use the valid base bundle's identity so
    // validation reaches the malformed field under test.
    let base_json = serde_json::to_string(&bundle_without_hash()).unwrap();
    bundle["modHash"] = serde_json::json!(canonical_bundle_hash(&base_json).unwrap());
    bundle
}

fn reference_fragments() -> (String, Vec<String>, Vec<String>, Vec<String>) {
    let bundle = bundle_without_hash();
    let manifest = serde_json::to_string(&bundle["manifest"]).unwrap();
    let units = vec![serde_json::to_string(&bundle["units"][0]).unwrap()];
    let traits = vec![serde_json::to_string(&bundle["traits"][0]).unwrap()];
    let abilities = vec![serde_json::to_string(&bundle["abilities"][0]).unwrap()];
    (manifest, units, traits, abilities)
}

fn as_refs(values: &[String]) -> Vec<&str> {
    values.iter().map(String::as_str).collect()
}

#[test]
fn valid_hashed_pack_is_accepted_with_stable_identity() {
    let (json, hash) = bundle_json_and_hash();
    let pack = PluginData::from_json(&json).expect("valid hashed pack");
    assert_eq!(pack.manifest.id, "reference_embers");
    let bundle = serde_json::to_string(&bundle_without_hash()).unwrap();
    assert_eq!(canonical_bundle_hash(&bundle).unwrap(), hash);
}

#[test]
fn bundle_without_hash_is_rejected_on_creation() {
    let json = serde_json::to_string(&bundle_without_hash()).unwrap();
    let error = PluginData::from_json(&json)
        .expect_err("hash-less bundle must not create a pack")
        .to_string();
    assert!(
        error.contains("modHash") || error.contains("missing"),
        "unexpected error: {error}"
    );
}

#[test]
fn bundle_with_wrong_hash_is_rejected_on_creation() {
    let mut stamped = bundle_without_hash();
    stamped["modHash"] = serde_json::json!("f".repeat(64));
    let error = PluginData::from_json(&serde_json::to_string(&stamped).unwrap())
        .expect_err("mismatched hash must not create a pack")
        .to_string();
    assert!(error.contains("mismatch"), "unexpected error: {error}");

    let mut malformed = bundle_without_hash();
    malformed["modHash"] = serde_json::json!("not-a-hash");
    let error = PluginData::from_json(&serde_json::to_string(&malformed).unwrap())
        .expect_err("malformed hash must not create a pack")
        .to_string();
    assert!(error.contains("modHash"), "unexpected error: {error}");
}

#[test]
fn fragments_assemble_only_after_validation() {
    let (manifest, units, traits, abilities) = reference_fragments();
    let pack = PluginData::from_json_files(
        &manifest,
        &as_refs(&units),
        &as_refs(&traits),
        &as_refs(&abilities),
    )
    .expect("valid fragments assemble");
    assert_eq!(pack.units.len(), 1);

    let bad_unit = r#"{
        "id": "ember_scout",
        "name": "Ember Scout",
        "cost": 9,
        "traits": ["emberkin"],
        "stats": {"hp": 500, "atk": 45, "range": 1, "attack_speed_milli": 700}
    }"#;
    let error = PluginData::from_json_files(
        &manifest,
        &[bad_unit],
        &as_refs(&traits),
        &as_refs(&abilities),
    )
    .expect_err("invalid fragments must not assemble unvalidated")
    .to_string();
    assert!(error.contains("cost"), "unexpected error: {error}");

    let (_, hash) = bundle_json_and_hash();
    let bound = PluginData::from_json_files_with_hash(
        &manifest,
        &as_refs(&units),
        &as_refs(&traits),
        &as_refs(&abilities),
        &hash,
    )
    .expect("fragments bind to the correct identity");
    assert_eq!(bound.manifest.id, pack.manifest.id);

    let error = PluginData::from_json_files_with_hash(
        &manifest,
        &as_refs(&units),
        &as_refs(&traits),
        &as_refs(&abilities),
        &"0".repeat(64),
    )
    .expect_err("fragments must not bind to a wrong identity")
    .to_string();
    assert!(error.contains("mismatch"), "unexpected error: {error}");
}

#[test]
fn replay_creation_and_execution_require_the_bound_hash() {
    let (manifest, units, traits, abilities) = reference_fragments();
    let pack = PluginData::from_json_files(
        &manifest,
        &as_refs(&units),
        &as_refs(&traits),
        &as_refs(&abilities),
    )
    .expect("valid fragments assemble");
    let (_, hash) = bundle_json_and_hash();
    let seed = 123u64;

    let live = Match::new(pack.clone(), seed);
    let replay =
        Replay::new_with_metadata(seed, hash.clone(), engine_version(), REPLAY_API_VERSION)
            .with_final_state_hash(live.state_hash().to_string());
    let encoded = replay.to_json().expect("bound replay exports");

    let imported = Replay::from_json(&encoded).expect("bound replay imports");
    let result = run_replay_with_mod_hash(pack.clone(), &imported, &hash)
        .expect("execution with the bound hash");
    assert_eq!(result, live.state_hash());

    let error = run_replay_with_mod_hash(pack.clone(), &imported, &"2".repeat(64))
        .expect_err("execution with a foreign hash must fail")
        .to_string();
    assert!(
        error.contains("mismatch") || error.contains("mod"),
        "unexpected error: {error}"
    );

    let mut tampered: serde_json::Value = serde_json::from_str(&encoded).unwrap();
    tampered
        .as_object_mut()
        .expect("replay object")
        .remove("mod_hash");
    let error = Replay::from_json(&serde_json::to_string(&tampered).unwrap())
        .expect_err("hash-less replay must not import")
        .to_string();
    assert!(
        error.contains("mod_hash") || error.contains("missing"),
        "unexpected error: {error}"
    );
}

#[test]
fn presentation_metadata_does_not_move_the_semantic_identity() {
    let plain = serde_json::to_string(&bundle_without_hash()).unwrap();
    let plain_hash = canonical_bundle_hash(&plain).expect("valid bundle hashes");

    // Fixing art/art_url onto the pack keeps the loader/engine identity.
    let art = serde_json::to_string(&bundle_with_art()).unwrap();
    let art_hash = canonical_bundle_hash(&art).expect("art bundle hashes");
    assert_eq!(art_hash, plain_hash);

    // The engine-side bundle after `prepareEnginePlugin` (presentation
    // stripped on the client) hashes to the same identity.
    let stripped = serde_json::to_string(&strip_presentation(&bundle_with_art())).unwrap();
    assert_eq!(
        canonical_bundle_hash(&stripped).expect("stripped bundle hashes"),
        plain_hash
    );

    // A stamped art bundle binds to the same identity at creation.
    let mut stamped = bundle_with_art();
    stamped["modHash"] = serde_json::Value::String(plain_hash.clone());
    let pack = PluginData::from_json(&serde_json::to_string(&stamped).unwrap())
        .expect("art bundle binds to the semantic identity");
    assert_eq!(pack.manifest.id, "reference_embers");
}

#[test]
fn gameplay_still_moves_the_semantic_identity() {
    let plain = serde_json::to_string(&bundle_without_hash()).unwrap();
    let plain_hash = canonical_bundle_hash(&plain).expect("valid bundle hashes");

    let mut gameplay_changed = bundle_without_hash();
    gameplay_changed["units"][0]["cost"] = serde_json::json!(2);
    let changed_hash = canonical_bundle_hash(&serde_json::to_string(&gameplay_changed).unwrap())
        .expect("gameplay bundle hashes");
    assert_ne!(changed_hash, plain_hash);
}

#[test]
fn unpinned_and_malformed_art_declarations_are_rejected() {
    // Remote art_url without a pinned record is rejected (loader parity).
    let mut unpinned = bundle_without_hash();
    unpinned["units"][0]["art_url"] = serde_json::json!("https://cdn.invalid/scout.png");
    let error = canonical_bundle_hash(&serde_json::to_string(&unpinned).unwrap())
        .expect_err("unpinned remote art must not hash")
        .to_string();
    assert!(
        error.contains("UnpinnedRemoteArt"),
        "unexpected error: {error}"
    );

    // Malformed pin shape is rejected.
    let mut malformed = bundle_without_hash();
    malformed["units"][0]["art_url"] = serde_json::json!("assets/ember_scout.png");
    malformed["units"][0]["art"] = serde_json::json!({
        "file": "assets/ember_scout.png",
        "sha256": "not-a-hash",
        "bytes": 128,
        "mime": "image/png",
        "width": 256,
        "height": 256
    });
    let error = canonical_bundle_hash(&serde_json::to_string(&malformed).unwrap())
        .expect_err("malformed art pin must not hash")
        .to_string();
    assert!(error.contains("art"), "unexpected error: {error}");

    // Local art_url disagreeing with the pinned file is rejected.
    let mut mismatched = bundle_with_art();
    mismatched["units"][0]["art_url"] = serde_json::json!("assets/other.png");
    let error = canonical_bundle_hash(&serde_json::to_string(&mismatched).unwrap())
        .expect_err("mismatched art pin must not hash")
        .to_string();
    assert!(error.contains("art"), "unexpected error: {error}");
}
