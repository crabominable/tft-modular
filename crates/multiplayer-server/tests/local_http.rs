use axum::{body::to_bytes, body::Body, http::Request};
use engine_core::{PluginData, ValidatedPlugin};
use multiplayer_server::local::{LocalServerConfig, LocalServerState};
use serde_json::json;
use tower::ServiceExt;

fn reference_plugin() -> ValidatedPlugin {
    let manifest = include_str!("../../../mods/reference-mod/manifest.json");
    let source_units = [
        include_str!("../../../mods/reference-mod/units/ember_scout.json"),
        include_str!("../../../mods/reference-mod/units/stone_warden.json"),
        include_str!("../../../mods/reference-mod/units/mist_healer.json"),
    ];
    // The browser strips presentation-only sprite descriptors before the
    // gameplay bundle reaches engine-core.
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
    PluginData::from_json_files(manifest, &unit_refs, &traits, &abilities)
        .expect("reference plugin is valid")
}

fn app() -> axum::Router {
    let state = LocalServerState::new(reference_plugin(), LocalServerConfig::default())
        .expect("config is valid");
    multiplayer_server::local::local_router(state)
}

async fn json_response(response: axum::response::Response) -> serde_json::Value {
    let bytes = to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("response body is bounded");
    serde_json::from_slice(&bytes).expect("response is JSON")
}

#[tokio::test]
async fn health_returns_local_readiness() {
    let response = app()
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(json_response(response).await["status"], "ok");
}

#[tokio::test]
async fn room_http_requires_identity_and_enforces_membership() {
    let app = app();
    let missing_identity = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .body(Body::from(json!({"opponent_id":"bob"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing_identity.status(), 401);

    let invalid_opponent = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(json!({"opponent_id":"bad/id"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(invalid_opponent.status(), 400);

    let created = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(json!({"opponent_id":"bob"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(created.status(), 201);
    let created_body = json_response(created).await;
    let room_id = created_body["room_id"].as_str().unwrap();
    assert_ne!(room_id, "alice");
    assert_eq!(created_body["opponent_id"], "bob");

    let forbidden = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/v1/rooms/{room_id}"))
                .header("x-tft-test-player", "mallory")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(forbidden.status(), 403);

    let bob_view = app
        .oneshot(
            Request::builder()
                .uri(format!("/v1/rooms/{room_id}"))
                .header("x-tft-test-player", "bob")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bob_view.status(), 200);
    assert_eq!(json_response(bob_view).await["player_id"], 1);
}

fn custom_bundle_json() -> (serde_json::Value, String) {
    let manifest = r#"{
        "id": "custom_mod",
        "name": "Custom Mod",
        "version": "1.0.0",
        "api_version": "1.0.0"
    }"#;
    let units = [r#"{
        "id": "u1",
        "name": "Unit One",
        "cost": 1,
        "traits": ["t1"],
        "ability_id": "a1",
        "stats": { "hp": 500, "atk": 45, "armor": 10, "mr": 10, "range": 1, "attack_speed_milli": 700 }
    }"#];
    let traits = [r#"{
        "id": "t1",
        "name": "Trait One",
        "breakpoints": [{ "min_units": 1, "modifiers": [] }]
    }"#];
    let abilities = [r#"{
        "id": "a1",
        "name": "Ability One",
        "trigger": "ON_CAST",
        "targeting": { "type": "SELF" },
        "effects": [{ "type": "DAMAGE", "amount": 50 }]
    }"#];
    let plugin = PluginData::from_json_files(manifest, &units, &traits, &abilities).unwrap();
    let mod_hash = plugin
        .mod_hash()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let bundle = serde_json::json!({
        "manifest": serde_json::from_str::<serde_json::Value>(manifest).unwrap(),
        "units": [serde_json::from_str::<serde_json::Value>(units[0]).unwrap()],
        "traits": [serde_json::from_str::<serde_json::Value>(traits[0]).unwrap()],
        "abilities": [serde_json::from_str::<serde_json::Value>(abilities[0]).unwrap()],
        "modHash": mod_hash,
    });
    (bundle, mod_hash)
}

#[tokio::test]
async fn room_http_negotiates_custom_pack_bundle() {
    let app = app();
    let (bundle, mod_hash) = custom_bundle_json();

    let created = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(
                    json!({
                        "opponent_id": "bob",
                        "mod_hash": mod_hash,
                        "bundle": bundle
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(created.status(), 201);
    let created_body = json_response(created).await;
    let room_id = created_body["room_id"].as_str().unwrap();
    assert_eq!(created_body["mod_hash"], mod_hash);

    let bob_view = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/v1/rooms/{room_id}"))
                .header("x-tft-test-player", "bob")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bob_view.status(), 200);
    let bob_body = json_response(bob_view).await;
    assert_eq!(bob_body["mod_hash"], mod_hash);

    let mismatched = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(
                    json!({
                        "opponent_id": "bob",
                        "mod_hash": "f".repeat(64),
                        "bundle": bundle
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mismatched.status(), 400);

    let unknown_pack = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(
                    json!({
                        "opponent_id": "bob",
                        "mod_hash": "e".repeat(64),
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unknown_pack.status(), 404);
}

#[tokio::test]
async fn room_http_negotiates_distribution_envelope_with_content_hash_and_pack_files() {
    let app = app();
    let (bundle, mod_hash) = custom_bundle_json();
    let content_hash = "c".repeat(64);
    let pack_files = json!({
        "manifest.json": "eyAiaWQiOiAiY3VzdG9tX21vZCIgfQ==",
        "assets/icon.png": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    });

    let created = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(
                    json!({
                        "opponent_id": "bob",
                        "mod_hash": mod_hash,
                        "bundle": bundle,
                        "content_hash": content_hash,
                        "pack_files": pack_files,
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(created.status(), 201);
    let created_body = json_response(created).await;
    let room_id = created_body["room_id"].as_str().unwrap();
    assert_eq!(created_body["mod_hash"], mod_hash);
    assert_eq!(created_body["content_hash"], content_hash);

    let bob_view = app
        .oneshot(
            Request::builder()
                .uri(format!("/v1/rooms/{room_id}"))
                .header("x-tft-test-player", "bob")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bob_view.status(), 200);
    let bob_body = json_response(bob_view).await;
    assert_eq!(bob_body["mod_hash"], mod_hash);
    assert_eq!(bob_body["content_hash"], content_hash);
    assert_eq!(
        bob_body["pack_files"]["manifest.json"],
        "eyAiaWQiOiAiY3VzdG9tX21vZCIgfQ=="
    );
    assert_eq!(bob_body["pack_files"]["assets/icon.png"], "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==");
}

#[tokio::test]
async fn room_http_rejects_invalid_content_hash_syntax() {
    let app = app();
    let (bundle, mod_hash) = custom_bundle_json();

    for bad_hash in [
        "short",
        "g".repeat(64).as_str(),
        "x".repeat(64).as_str(),
        "",
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/rooms")
                    .header("content-type", "application/json")
                    .header("x-tft-test-player", "alice")
                    .body(Body::from(
                        json!({
                            "opponent_id": "bob",
                            "mod_hash": mod_hash,
                            "bundle": bundle,
                            "content_hash": bad_hash,
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 400);
        let body = json_response(response).await;
        assert_eq!(body["code"], "invalid_content_hash");
    }
}

#[tokio::test]
async fn room_http_rejects_unsafe_pack_paths_and_invalid_base64() {
    let app = app();
    let (bundle, mod_hash) = custom_bundle_json();
    let content_hash = "c".repeat(64);

    let unsafe_paths = [
        "../traversal.json",
        "/absolute/path.json",
        "nested/../escape.json",
        "assets//double_slash.png",
        "assets/./current.png",
        "c:/windows/win.ini",
        "assets\\backslash.png",
    ];

    for unsafe_path in unsafe_paths {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/rooms")
                    .header("content-type", "application/json")
                    .header("x-tft-test-player", "alice")
                    .body(Body::from(
                        json!({
                            "opponent_id": "bob",
                            "mod_hash": mod_hash,
                            "bundle": bundle,
                            "content_hash": content_hash,
                            "pack_files": {
                                unsafe_path: "eyAiaWQiOiAiY3VzdG9tX21vZCIgfQ=="
                            },
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            400,
            "expected 400 for unsafe path {unsafe_path}"
        );
        let body = json_response(response).await;
        assert_eq!(body["code"], "invalid_pack_files");
    }

    // Invalid base64
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(
                    json!({
                        "opponent_id": "bob",
                        "mod_hash": mod_hash,
                        "bundle": bundle,
                        "content_hash": content_hash,
                        "pack_files": {
                            "manifest.json": "not valid base64???"
                        },
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    let body = json_response(response).await;
    assert_eq!(body["code"], "invalid_pack_files");

    // Excess entries (> 1024)
    let mut too_many_files = serde_json::Map::new();
    for i in 0..1025 {
        too_many_files.insert(format!("file_{i}.json"), json!("e30="));
    }
    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(
                    json!({
                        "opponent_id": "bob",
                        "mod_hash": mod_hash,
                        "bundle": bundle,
                        "content_hash": content_hash,
                        "pack_files": too_many_files,
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    let body = json_response(response).await;
    assert_eq!(body["code"], "invalid_pack_files");
}

#[tokio::test]
async fn room_http_enforces_atomic_envelope_pair() {
    let app = app();
    let (bundle, mod_hash) = custom_bundle_json();
    let content_hash = "c".repeat(64);
    let pack_files = json!({
        "manifest.json": "eyAiaWQiOiAiY3VzdG9tX21vZCIgfQ==",
    });

    let hash_without_files = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(
                    json!({
                        "opponent_id": "bob",
                        "mod_hash": mod_hash,
                        "bundle": bundle,
                        "content_hash": content_hash,
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(hash_without_files.status(), 400);
    let body = json_response(hash_without_files).await;
    assert_eq!(body["code"], "invalid_pack_files");

    let files_without_hash = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-tft-test-player", "alice")
                .body(Body::from(
                    json!({
                        "opponent_id": "bob",
                        "mod_hash": mod_hash,
                        "bundle": bundle,
                        "pack_files": pack_files,
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(files_without_hash.status(), 400);
    let body = json_response(files_without_hash).await;
    assert_eq!(body["code"], "invalid_content_hash");
}
