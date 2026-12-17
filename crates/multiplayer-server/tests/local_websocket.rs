use engine_core::{
    engine_version, replay::REPLAY_API_VERSION, Command, PluginData, ValidatedPlugin,
};
use futures_util::{SinkExt, StreamExt};
use multiplayer_protocol::{decode_server, ClientMessage, ServerMessage, PROTOCOL_VERSION};
use multiplayer_server::local::{local_router, LocalServerConfig, LocalServerState};
use tokio::net::TcpListener;
use tokio::time::{timeout, Duration};
use tokio_tungstenite::{
    connect_async, tungstenite::client::IntoClientRequest, tungstenite::Message,
};

fn reference_plugin() -> ValidatedPlugin {
    let manifest = include_str!("../../../mods/reference-mod/manifest.json");
    let source_units = [
        include_str!("../../../mods/reference-mod/units/ember_scout.json"),
        include_str!("../../../mods/reference-mod/units/mist_healer.json"),
        include_str!("../../../mods/reference-mod/units/stone_warden.json"),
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
        include_str!("../../../mods/reference-mod/traits/bulwark.json"),
        include_str!("../../../mods/reference-mod/traits/emberkin.json"),
    ];
    let abilities = [
        include_str!("../../../mods/reference-mod/abilities/guard_pulse.json"),
        include_str!("../../../mods/reference-mod/abilities/mist_balm.json"),
        include_str!("../../../mods/reference-mod/abilities/spark_cut.json"),
    ];
    PluginData::from_json_files(manifest, &unit_refs, &traits, &abilities)
        .expect("reference plugin is valid")
}

fn hex_hash(hash: [u8; 32]) -> String {
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn hello(identity: &str, mod_hash: String) -> ClientMessage {
    ClientMessage::Hello {
        protocol_version: PROTOCOL_VERSION,
        client_id: identity.to_owned(),
        engine_version: engine_version().to_owned(),
        api_version: REPLAY_API_VERSION.to_owned(),
        mod_hash,
        resume_token: None,
    }
}

async fn next_server<S>(socket: &mut tokio_tungstenite::WebSocketStream<S>) -> ServerMessage
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let message = socket
        .next()
        .await
        .expect("server sends a message")
        .expect("websocket message is valid");
    decode_server(
        message
            .into_text()
            .expect("server message is text")
            .as_bytes(),
    )
    .expect("server message follows the protocol")
}

async fn send_client<S>(socket: &mut tokio_tungstenite::WebSocketStream<S>, message: ClientMessage)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let payload = multiplayer_protocol::encode_client(&message).expect("client message is valid");
    socket
        .send(Message::Text(String::from_utf8(payload).unwrap().into()))
        .await
        .expect("client message sends");
}

#[tokio::test]
async fn websocket_handshake_fanout_duplicate_and_stale_sequence_are_authoritative() {
    let plugin = reference_plugin();
    let mod_hash = hex_hash(plugin.mod_hash());
    let state = LocalServerState::new(plugin, LocalServerConfig::default()).unwrap();
    let room = state.create_room("alice", "bob").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, local_router(state)).await.unwrap();
    });

    let ws_url = format!("ws://{address}/v1/rooms/{}/ws", room.room_id);
    let mut alice_request = ws_url.clone().into_client_request().unwrap();
    alice_request
        .headers_mut()
        .insert("x-tft-test-player", "alice".parse().unwrap());
    let (mut alice, _) = connect_async(alice_request).await.unwrap();
    send_client(&mut alice, hello("alice", mod_hash.clone())).await;
    assert!(matches!(
        next_server(&mut alice).await,
        ServerMessage::HelloAccepted { player_id: 0, .. }
    ));
    assert!(matches!(
        next_server(&mut alice).await,
        ServerMessage::ResyncSnapshot { server_seq: 0, .. }
    ));

    let mut bob_request = ws_url.clone().into_client_request().unwrap();
    bob_request
        .headers_mut()
        .insert("x-tft-test-player", "bob".parse().unwrap());
    let (mut bob, _) = connect_async(bob_request).await.unwrap();
    send_client(&mut bob, hello("bob", mod_hash)).await;
    assert!(matches!(
        next_server(&mut bob).await,
        ServerMessage::HelloAccepted { player_id: 1, .. }
    ));
    assert!(matches!(
        next_server(&mut bob).await,
        ServerMessage::ResyncSnapshot { server_seq: 0, .. }
    ));

    send_client(
        &mut alice,
        ClientMessage::Command {
            match_id: room.room_id.clone(),
            command_id: "reroll-1".into(),
            expected_server_seq: 0,
            command: Command::Reroll,
        },
    )
    .await;
    assert!(matches!(
        next_server(&mut alice).await,
        ServerMessage::MatchUpdate { server_seq: 1, .. }
    ));
    assert!(matches!(
        next_server(&mut bob).await,
        ServerMessage::MatchUpdate { server_seq: 1, .. }
    ));

    send_client(
        &mut alice,
        ClientMessage::Command {
            match_id: room.room_id.clone(),
            command_id: "reroll-1".into(),
            expected_server_seq: 0,
            command: Command::BuyExp,
        },
    )
    .await;
    assert!(matches!(
        next_server(&mut alice).await,
        ServerMessage::MatchUpdate { server_seq: 1, .. }
    ));
    assert!(timeout(Duration::from_millis(100), bob.next())
        .await
        .is_err());

    send_client(
        &mut alice,
        ClientMessage::Command {
            match_id: room.room_id,
            command_id: "stale-1".into(),
            expected_server_seq: 0,
            command: Command::BuyExp,
        },
    )
    .await;
    assert!(
        matches!(next_server(&mut alice).await, ServerMessage::Error { code, .. } if code == "stale_sequence")
    );
    assert!(matches!(
        next_server(&mut alice).await,
        ServerMessage::ResyncSnapshot { server_seq: 1, .. }
    ));

    alice.close(None).await.unwrap();
    bob.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn websocket_rejects_unassigned_identity_before_upgrade() {
    let plugin = reference_plugin();
    let state = LocalServerState::new(plugin, LocalServerConfig::default()).unwrap();
    let room = state.create_room("alice", "bob").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, local_router(state)).await.unwrap();
    });
    let mut request = format!("ws://{address}/v1/rooms/{}/ws", room.room_id)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("x-tft-test-player", "mallory".parse().unwrap());
    assert!(connect_async(request).await.is_err());
    server.abort();
}

#[tokio::test]
async fn websocket_accepts_browser_style_connection_and_authenticates_hello_identity() {
    let plugin = reference_plugin();
    let mod_hash = hex_hash(plugin.mod_hash());
    let state = LocalServerState::new(plugin, LocalServerConfig::default()).unwrap();
    let room = state.create_room("alice", "bob").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, local_router(state)).await.unwrap();
    });

    let ws_url = format!("ws://{address}/v1/rooms/{}/ws", room.room_id);
    let (mut socket, _) = connect_async(ws_url).await.unwrap();
    send_client(&mut socket, hello("alice", mod_hash)).await;
    assert!(matches!(
        next_server(&mut socket).await,
        ServerMessage::HelloAccepted { player_id: 0, .. }
    ));
    assert!(matches!(
        next_server(&mut socket).await,
        ServerMessage::ResyncSnapshot { server_seq: 0, .. }
    ));

    socket.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn websocket_reports_malformed_initial_frame_before_closing() {
    let plugin = reference_plugin();
    let state = LocalServerState::new(plugin, LocalServerConfig::default()).unwrap();
    let room = state.create_room("alice", "bob").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, local_router(state)).await.unwrap();
    });
    let mut request = format!("ws://{address}/v1/rooms/{}/ws", room.room_id)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("x-tft-test-player", "alice".parse().unwrap());
    let (mut socket, _) = connect_async(request).await.unwrap();
    socket
        .send(Message::Text("not-json".to_owned().into()))
        .await
        .unwrap();
    assert!(
        matches!(next_server(&mut socket).await, ServerMessage::Error { code, .. } if code == "protocol_error")
    );
    socket.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn websocket_disconnect_pauses_commands_and_reconnect_restores_the_room() {
    let plugin = reference_plugin();
    let mod_hash = hex_hash(plugin.mod_hash());
    let state = LocalServerState::new(plugin, LocalServerConfig::default()).unwrap();
    let room = state.create_room("alice", "bob").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, local_router(state)).await.unwrap();
    });
    let ws_url = format!("ws://{address}/v1/rooms/{}/ws", room.room_id);

    let mut alice_request = ws_url.clone().into_client_request().unwrap();
    alice_request
        .headers_mut()
        .insert("x-tft-test-player", "alice".parse().unwrap());
    let (mut alice, _) = connect_async(alice_request).await.unwrap();
    send_client(&mut alice, hello("alice", mod_hash.clone())).await;
    next_server(&mut alice).await;
    next_server(&mut alice).await;

    let mut bob_request = ws_url.clone().into_client_request().unwrap();
    bob_request
        .headers_mut()
        .insert("x-tft-test-player", "bob".parse().unwrap());
    let (mut bob, _) = connect_async(bob_request).await.unwrap();
    send_client(&mut bob, hello("bob", mod_hash.clone())).await;
    next_server(&mut bob).await;
    next_server(&mut bob).await;
    bob.close(None).await.unwrap();
    tokio::time::sleep(Duration::from_millis(25)).await;

    send_client(
        &mut alice,
        ClientMessage::Command {
            match_id: room.room_id.clone(),
            command_id: "paused".into(),
            expected_server_seq: 0,
            command: Command::Reroll,
        },
    )
    .await;
    assert!(
        matches!(next_server(&mut alice).await, ServerMessage::Error { code, .. } if code == "waiting_for_opponent")
    );

    let mut bob_request = ws_url.into_client_request().unwrap();
    bob_request
        .headers_mut()
        .insert("x-tft-test-player", "bob".parse().unwrap());
    let (mut bob, _) = connect_async(bob_request).await.unwrap();
    send_client(&mut bob, hello("bob", mod_hash)).await;
    assert!(matches!(
        next_server(&mut bob).await,
        ServerMessage::HelloAccepted { .. }
    ));
    assert!(matches!(
        next_server(&mut bob).await,
        ServerMessage::ResyncSnapshot { server_seq: 0, .. }
    ));

    send_client(
        &mut alice,
        ClientMessage::Command {
            match_id: room.room_id,
            command_id: "resumed".into(),
            expected_server_seq: 0,
            command: Command::Reroll,
        },
    )
    .await;
    assert!(matches!(
        next_server(&mut alice).await,
        ServerMessage::MatchUpdate { server_seq: 1, .. }
    ));
    assert!(matches!(
        next_server(&mut bob).await,
        ServerMessage::MatchUpdate { server_seq: 1, .. }
    ));
    alice.close(None).await.unwrap();
    bob.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn websocket_keeps_duplicate_identity_connection_alive_after_one_tab_closes() {
    let plugin = reference_plugin();
    let mod_hash = hex_hash(plugin.mod_hash());
    let state = LocalServerState::new(plugin, LocalServerConfig::default()).unwrap();
    let room = state.create_room("alice", "bob").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, local_router(state)).await.unwrap();
    });
    let ws_url = format!("ws://{address}/v1/rooms/{}/ws", room.room_id);

    let mut first_request = ws_url.clone().into_client_request().unwrap();
    first_request
        .headers_mut()
        .insert("x-tft-test-player", "alice".parse().unwrap());
    let (mut first_alice, _) = connect_async(first_request).await.unwrap();
    send_client(&mut first_alice, hello("alice", mod_hash.clone())).await;
    next_server(&mut first_alice).await;
    next_server(&mut first_alice).await;

    let mut second_request = ws_url.clone().into_client_request().unwrap();
    second_request
        .headers_mut()
        .insert("x-tft-test-player", "alice".parse().unwrap());
    let (mut second_alice, _) = connect_async(second_request).await.unwrap();
    send_client(&mut second_alice, hello("alice", mod_hash.clone())).await;
    next_server(&mut second_alice).await;
    next_server(&mut second_alice).await;

    let mut bob_request = ws_url.into_client_request().unwrap();
    bob_request
        .headers_mut()
        .insert("x-tft-test-player", "bob".parse().unwrap());
    let (mut bob, _) = connect_async(bob_request).await.unwrap();
    send_client(&mut bob, hello("bob", mod_hash)).await;
    next_server(&mut bob).await;
    next_server(&mut bob).await;

    first_alice.close(None).await.unwrap();
    tokio::time::sleep(Duration::from_millis(25)).await;

    send_client(
        &mut second_alice,
        ClientMessage::Command {
            match_id: room.room_id,
            command_id: "duplicate-tab-stays-active".into(),
            expected_server_seq: 0,
            command: Command::Reroll,
        },
    )
    .await;
    assert!(matches!(
        next_server(&mut second_alice).await,
        ServerMessage::MatchUpdate { server_seq: 1, .. }
    ));
    assert!(matches!(
        next_server(&mut bob).await,
        ServerMessage::MatchUpdate { server_seq: 1, .. }
    ));

    second_alice.close(None).await.unwrap();
    bob.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn websocket_negotiates_custom_pack_and_rejects_mismatched_mod_hash() {
    let manifest = r#"{
        "id": "custom_ws_mod",
        "name": "Custom WS Mod",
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
    let custom_plugin = PluginData::from_json_files(manifest, &units, &traits, &abilities).unwrap();
    let custom_hash = hex_hash(custom_plugin.mod_hash());
    let bundle = serde_json::json!({
        "manifest": serde_json::from_str::<serde_json::Value>(manifest).unwrap(),
        "units": [serde_json::from_str::<serde_json::Value>(units[0]).unwrap()],
        "traits": [serde_json::from_str::<serde_json::Value>(traits[0]).unwrap()],
        "abilities": [serde_json::from_str::<serde_json::Value>(abilities[0]).unwrap()],
        "modHash": custom_hash,
    });

    let default_plugin = reference_plugin();
    let default_hash = hex_hash(default_plugin.mod_hash());

    let state = LocalServerState::new(default_plugin, LocalServerConfig::default()).unwrap();
    let room = state
        .create_room_for_request("alice", "bob", Some(&custom_hash), Some(&bundle))
        .unwrap();
    assert_eq!(room.mod_hash, custom_hash);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, local_router(state)).await.unwrap();
    });

    let ws_url = format!("ws://{address}/v1/rooms/{}/ws", room.room_id);

    // 1. Connecting with default hash instead of negotiated custom hash -> rejected with incompatible_hello
    let mut wrong_request = ws_url.clone().into_client_request().unwrap();
    wrong_request
        .headers_mut()
        .insert("x-tft-test-player", "alice".parse().unwrap());
    let (mut wrong_alice, _) = connect_async(wrong_request).await.unwrap();
    send_client(&mut wrong_alice, hello("alice", default_hash)).await;
    let rejection = next_server(&mut wrong_alice).await;
    assert!(matches!(
        rejection,
        ServerMessage::Error { ref code, .. } if code == "incompatible_hello"
    ));

    // 2. Connecting with matching custom hash -> accepted
    let mut alice_request = ws_url.into_client_request().unwrap();
    alice_request
        .headers_mut()
        .insert("x-tft-test-player", "alice".parse().unwrap());
    let (mut alice, _) = connect_async(alice_request).await.unwrap();
    send_client(&mut alice, hello("alice", custom_hash.clone())).await;
    assert!(matches!(
        next_server(&mut alice).await,
        ServerMessage::HelloAccepted { player_id: 0, ref mod_hash, .. } if mod_hash == &custom_hash
    ));

    server.abort();
}
