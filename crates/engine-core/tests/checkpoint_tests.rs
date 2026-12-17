use engine_core::{
    CheckpointError, Command, DefId, Manifest, Match, MatchCheckpoint, MatchConfig, PluginData,
    SeatKind, UnitDef, UnitStats, ValidatedPlugin, MAX_MATCH_CHECKPOINT_BYTES,
};
use sha2::{Digest, Sha256};

fn rewrite_checkpoint_payload(bytes: &[u8], mutate: impl FnOnce(&mut String)) -> Vec<u8> {
    let payload_end = bytes.len() - 32;
    let mut payload = std::str::from_utf8(&bytes[14..payload_end])
        .unwrap()
        .to_owned();
    mutate(&mut payload);
    let payload = payload.into_bytes();
    let digest = Sha256::digest(&payload);
    let payload_len = u32::try_from(payload.len())
        .expect("test checkpoint payload fits the envelope")
        .to_le_bytes();
    let mut rewritten = bytes[..14].to_vec();
    rewritten[10..14].copy_from_slice(&payload_len);
    rewritten.extend_from_slice(&payload);
    rewritten.extend_from_slice(&digest);
    rewritten
}

fn replace_json_field(payload: &mut String, field: &str, replacement: &str) {
    let marker = format!("\"{field}\":");
    let start = payload.find(&marker).expect("field exists") + marker.len();
    let end = start
        + payload[start..]
            .find(|character| character == ',' || character == '}')
            .expect("field value ends");
    payload.replace_range(start..end, replacement);
}

fn replace_json_array_item(payload: &mut String, field: &str, index: usize, replacement: &str) {
    let marker = format!("\"{field}\":[");
    let mut start = payload.find(&marker).expect("array exists") + marker.len();
    for _ in 0..index {
        start += payload[start..].find(',').expect("array item separator") + 1;
    }
    let end = start
        + payload[start..]
            .find(|character| character == ',' || character == ']')
            .expect("array item ends");
    payload.replace_range(start..end, replacement);
}

fn plugin() -> ValidatedPlugin {
    plugin_with_id("checkpoint-test")
}

fn plugin_with_id(id: &str) -> ValidatedPlugin {
    ValidatedPlugin::from_data(PluginData {
        manifest: Manifest {
            id: id.into(),
            name: "Checkpoint test".into(),
            version: "1.0.0".into(),
            api_version: "1.0.0".into(),
            description: None,
        },
        units: (0..8)
            .map(|index| UnitDef {
                id: DefId::new(format!("u{index}")),
                name: format!("Unit {index}"),
                cost: 1,
                traits: vec![],
                ability_id: None,
                stats: UnitStats {
                    hp: 200,
                    atk: 40,
                    armor: 0,
                    mr: 0,
                    range: 1,
                    attack_speed_milli: 1000,
                },
            })
            .collect(),
        traits: vec![],
        abilities: vec![],
    })
    .expect("test plugin validates")
}

fn assert_tail_parity(mut original: Match, plugin: ValidatedPlugin, player_count: u8) {
    let checkpoint = MatchCheckpoint::capture(&original).expect("capture match");
    let bytes = checkpoint.to_bytes().expect("encode checkpoint");
    let decoded = MatchCheckpoint::from_bytes(&bytes).expect("decode checkpoint");
    let mut restored = decoded.restore(plugin).expect("restore checkpoint");
    assert_eq!(original.snapshot(), restored.snapshot());

    for player in 0..player_count {
        let left = original
            .apply(player, Command::Reroll)
            .expect("reroll original");
        let right = restored
            .apply(player, Command::Reroll)
            .expect("reroll restored");
        assert_eq!(left, right);
    }
    for player in 0..player_count {
        let left = original
            .apply(player, Command::EndShopPhase)
            .expect("end original shop");
        let right = restored
            .apply(player, Command::EndShopPhase)
            .expect("end restored shop");
        assert_eq!(left, right);
    }
    assert_eq!(original.snapshot(), restored.snapshot());
    assert_eq!(original.state_hash(), restored.state_hash());
}

#[test]
fn checkpoint_round_trips_open_duel_shop_and_preserves_rng_tail() {
    let plugin = plugin();
    let game = Match::with_config(plugin.clone(), 17, MatchConfig::two_player());
    assert_tail_parity(game, plugin, 2);
}

#[test]
fn checkpoint_round_trips_eight_human_shops_and_preserves_rng_tail() {
    let plugin = plugin();
    let game = Match::new_eight_player_with_seats(plugin.clone(), 29, [SeatKind::Human; 8]);
    assert_tail_parity(game, plugin, 8);
}

#[test]
fn checkpoint_tail_preserves_allocator_and_match_end_events() {
    let validated = plugin();
    let mut original = Match::with_config(validated.clone(), 71, MatchConfig::two_player());
    let mut restored = MatchCheckpoint::capture(&original)
        .unwrap()
        .to_bytes()
        .and_then(|bytes| MatchCheckpoint::from_bytes(&bytes))
        .unwrap()
        .restore(validated)
        .unwrap();

    for command in [
        (0, Command::BuyUnit { shop_index: 0 }),
        (
            0,
            Command::PlaceUnit {
                unit_instance_id: 1,
                cell: (0, 0),
            },
        ),
        (
            0,
            Command::SellUnit {
                unit_instance_id: 1,
            },
        ),
        (0, Command::Reroll),
        (0, Command::BuyUnit { shop_index: 0 }),
        (
            0,
            Command::PlaceUnit {
                unit_instance_id: 2,
                cell: (0, 0),
            },
        ),
    ] {
        assert_eq!(
            original.apply(command.0, command.1.clone()).unwrap(),
            restored.apply(command.0, command.1).unwrap()
        );
    }
    assert_eq!(original.snapshot(), restored.snapshot());
    assert_eq!(original.state_hash(), restored.state_hash());

    for _ in 0..10 {
        for player in 0..2 {
            let left = original.apply(player, Command::EndShopPhase).unwrap();
            let right = restored.apply(player, Command::EndShopPhase).unwrap();
            assert_eq!(left, right);
            assert_eq!(original.snapshot(), restored.snapshot());
            assert_eq!(original.state_hash(), restored.state_hash());
            if original.phase() == engine_core::Phase::MatchEnd {
                assert!(left
                    .iter()
                    .any(|event| matches!(event, engine_core::Event::MatchEnded { .. })));
                return;
            }
        }
    }
    panic!("the test match should end within ten rounds");
}

#[test]
fn checkpoint_rejects_corruption_truncation_unknown_version_and_oversize() {
    let game = Match::with_config(plugin(), 97, MatchConfig::two_player());
    let bytes = MatchCheckpoint::capture(&game).unwrap().to_bytes().unwrap();
    assert_eq!(u16::from_le_bytes([bytes[8], bytes[9]]), 2);

    let mut tampered = bytes.clone();
    tampered[14] ^= 1;
    assert_eq!(
        MatchCheckpoint::from_bytes(&tampered),
        Err(CheckpointError::Integrity)
    );
    assert_eq!(
        MatchCheckpoint::from_bytes(&bytes[..bytes.len() - 1]),
        Err(CheckpointError::Malformed)
    );

    let mut future = bytes.clone();
    future[8..10].copy_from_slice(&99u16.to_le_bytes());
    assert_eq!(
        MatchCheckpoint::from_bytes(&future),
        Err(CheckpointError::UnsupportedVersion(99))
    );
    let mut previous = bytes.clone();
    previous[8..10].copy_from_slice(&1u16.to_le_bytes());
    assert_eq!(
        MatchCheckpoint::from_bytes(&previous),
        Err(CheckpointError::UnsupportedVersion(1))
    );
    assert_eq!(
        MatchCheckpoint::from_bytes(&vec![0; MAX_MATCH_CHECKPOINT_BYTES + 1]),
        Err(CheckpointError::TooLarge {
            actual: MAX_MATCH_CHECKPOINT_BYTES + 1,
            max: MAX_MATCH_CHECKPOINT_BYTES
        }),
    );
}

#[test]
fn checkpoint_restore_rejects_a_different_validated_mod() {
    let original_plugin = plugin();
    let game = Match::with_config(original_plugin, 101, MatchConfig::two_player());
    let checkpoint = MatchCheckpoint::capture(&game).unwrap();
    assert!(matches!(
        checkpoint.restore(plugin_with_id("different-mod")),
        Err(CheckpointError::IdentityMismatch)
    ));
}

#[test]
fn checkpoint_rejects_future_state_changes_with_only_the_envelope_digest_recomputed() {
    let cases: [(&str, Box<dyn Fn(&mut String)>); 10] = [
        (
            "duel rng",
            Box::new(|payload| replace_json_field(payload, "rng_state", "1")),
        ),
        (
            "duel seat 0",
            Box::new(|payload| replace_json_array_item(payload, "controllers", 0, "\"Ai\"")),
        ),
        (
            "duel seat 1",
            Box::new(|payload| replace_json_array_item(payload, "controllers", 1, "\"Ai\"")),
        ),
        (
            "eight rng",
            Box::new(|payload| replace_json_field(payload, "rng_state", "2")),
        ),
        (
            "eight seat 0",
            Box::new(|payload| replace_json_array_item(payload, "controllers", 0, "\"Ai\"")),
        ),
        (
            "eight seat 1",
            Box::new(|payload| replace_json_array_item(payload, "controllers", 1, "\"Ai\"")),
        ),
        (
            "eight seat 2",
            Box::new(|payload| replace_json_array_item(payload, "controllers", 2, "\"Ai\"")),
        ),
        (
            "eight seat 3",
            Box::new(|payload| replace_json_array_item(payload, "controllers", 3, "\"Ai\"")),
        ),
        (
            "eight seat 4",
            Box::new(|payload| replace_json_array_item(payload, "controllers", 4, "\"Ai\"")),
        ),
        (
            "eight seat 7",
            Box::new(|payload| replace_json_array_item(payload, "controllers", 7, "\"Ai\"")),
        ),
    ];
    let duel =
        MatchCheckpoint::capture(&Match::with_config(plugin(), 17, MatchConfig::two_player()))
            .unwrap()
            .to_bytes()
            .unwrap();
    let eight = MatchCheckpoint::capture(&Match::new_eight_player_with_seats(
        plugin(),
        29,
        [SeatKind::Human; 8],
    ))
    .unwrap()
    .to_bytes()
    .unwrap();

    for (label, mutate) in cases {
        let source = if label.starts_with("duel") {
            &duel
        } else {
            &eight
        };
        let tampered = rewrite_checkpoint_payload(source, |payload| mutate(payload));
        let envelope_payload = &tampered[14..tampered.len() - 32];
        let decoded: serde_json::Value = serde_json::from_slice(envelope_payload).unwrap();
        let canonical: serde_json::Value =
            serde_json::from_slice(&source[14..source.len() - 32]).unwrap();
        assert_ne!(
            decoded, canonical,
            "the {label} mutation must change its field"
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(envelope_payload)
                .unwrap()
                .get("engine_version"),
            serde_json::from_slice::<serde_json::Value>(&source[14..source.len() - 32])
                .unwrap()
                .get("engine_version"),
            "the {label} mutation must preserve unrelated fields"
        );
        assert_eq!(
            MatchCheckpoint::from_bytes(&tampered),
            Err(CheckpointError::Integrity),
            "tampered {label} must fail the internal continuation commitment"
        );
    }
}
