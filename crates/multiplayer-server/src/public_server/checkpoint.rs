//! Durable server checkpoints wrap the engine checkpoint with the state that
//! makes an online match authoritative across process restarts.

use super::{validate_recovery_profile_metadata, PublicAuthoritativeMatch};
use engine_core::{
    engine_version,
    replay::{Replay, ReplayMatchMode, MAX_REPLAY_COMMANDS, REPLAY_API_VERSION},
    MatchCheckpoint, MatchSnapshot, ValidatedPlugin, EIGHT_PLAYER_SEATS,
    MAX_MATCH_CHECKPOINT_BYTES,
};
use multiplayer_protocol::{PublicMatchSnapshot, MAX_ID_BYTES};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

const MAGIC: &[u8; 8] = b"ABUSCP\0\0";
const VERSION: u16 = 1;
const MAX_SERVER_CHECKPOINT_BYTES: usize = 8 * 1024 * 1024;
pub(super) const CHECKPOINT_INTERVAL: u64 = 64;

pub(super) fn should_capture_checkpoint(
    last_checkpoint_seq: Option<u64>,
    server_seq: u64,
    round_advanced: bool,
    finished: bool,
) -> bool {
    last_checkpoint_seq.is_none()
        || server_seq % CHECKPOINT_INTERVAL == 0
        || round_advanced
        || finished
}

pub(super) fn checkpoint_tail_within_bound(checkpoint_seq: u64, stored_seq: u64) -> bool {
    stored_seq >= checkpoint_seq && stored_seq - checkpoint_seq < CHECKPOINT_INTERVAL
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct AcceptedCommandId {
    pub(super) player_id: u8,
    pub(super) command_id: String,
    pub(super) server_seq: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Payload {
    match_id: String,
    participants: Vec<String>,
    checkpoint_seq: u64,
    engine_version: String,
    api_version: String,
    mod_hash: String,
    rules_version: String,
    engine_checkpoint_hex: String,
    #[serde(deserialize_with = "deserialize_replay_prefix")]
    replay_prefix: Replay,
    accepted_command_ids: Vec<AcceptedCommandId>,
    state_hash: String,
    spectator_server_seq: u64,
    spectator_snapshot: MatchSnapshot,
    spectator_available: bool,
}

fn deserialize_replay_prefix<'de, D>(deserializer: D) -> Result<Replay, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    let json = serde_json::to_string(&value).map_err(serde::de::Error::custom)?;
    Replay::from_json(&json).map_err(serde::de::Error::custom)
}

#[derive(Clone, Debug)]
pub(super) struct AuthoritativeCheckpoint {
    payload: Payload,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum DecodeError {
    MalformedEnvelope,
    UnsupportedVersion,
    Integrity,
    InvalidPayload,
    NonCanonicalPayload,
    InvalidState,
}

#[derive(Clone, Debug)]
pub(super) struct StoredCheckpoint {
    pub(super) seq: u64,
    pub(super) bytes: Vec<u8>,
    pub(super) hash: String,
    pub(super) state_hash: String,
}

pub(super) struct RestoredCheckpoint {
    pub(super) session: PublicAuthoritativeMatch,
    pub(super) seq: u64,
    pub(super) spectator_server_seq: u64,
    pub(super) spectator_snapshot: MatchSnapshot,
    pub(super) spectator_available: bool,
}

impl AuthoritativeCheckpoint {
    pub(super) fn capture(
        session: &PublicAuthoritativeMatch,
        spectator_server_seq: u64,
        spectator_snapshot: MatchSnapshot,
        spectator_available: bool,
    ) -> Result<Self, ()> {
        let (match_id, participants) = session.checkpoint_identity();
        let participant_array: [String; EIGHT_PLAYER_SEATS] =
            participants.clone().try_into().map_err(|_| ())?;
        let seq = session.server_seq();
        let replay_prefix = session.replay();
        let snapshot = session.snapshot();
        let state_hash = snapshot.state_hash.to_string();
        if replay_prefix.commands.len() as u64 != seq
            || replay_prefix.final_state_hash.as_deref() != Some(state_hash.as_str())
            || spectator_server_seq > seq
        {
            return Err(());
        }
        let safe_spectator =
            PublicMatchSnapshot::for_spectator(&spectator_snapshot, 0).map_err(|_| ())?;
        if safe_spectator.snapshot() != &spectator_snapshot {
            return Err(());
        }
        let accepted_command_ids = session
            .checkpoint_command_ids()
            .into_iter()
            .map(|(player_id, command_id, server_seq)| AcceptedCommandId {
                player_id,
                command_id,
                server_seq,
            })
            .collect();
        let engine_checkpoint_hex = encode_hex(&session.checkpoint_engine_state()?);
        let payload = Payload {
            match_id,
            participants: participant_array.into(),
            checkpoint_seq: seq,
            engine_version: engine_version().to_owned(),
            api_version: REPLAY_API_VERSION.to_owned(),
            mod_hash: session.mod_hash().to_owned(),
            rules_version: session.rules_version(),
            engine_checkpoint_hex,
            replay_prefix,
            accepted_command_ids,
            state_hash,
            spectator_server_seq,
            spectator_snapshot,
            spectator_available,
        };
        validate_payload(&payload)?;
        Ok(Self { payload })
    }

    pub(super) fn from_bytes(bytes: &[u8]) -> Result<Self, DecodeError> {
        if bytes.len() > MAX_SERVER_CHECKPOINT_BYTES
            || bytes.len() < MAGIC.len() + 2 + 4 + 32
            || &bytes[..MAGIC.len()] != MAGIC
        {
            return Err(DecodeError::MalformedEnvelope);
        }
        let version = u16::from_le_bytes([bytes[8], bytes[9]]);
        if version != VERSION {
            return Err(DecodeError::UnsupportedVersion);
        }
        let payload_len = u32::from_le_bytes([bytes[10], bytes[11], bytes[12], bytes[13]]) as usize;
        let payload_start = 14usize;
        let payload_end = payload_start
            .checked_add(payload_len)
            .ok_or(DecodeError::MalformedEnvelope)?;
        if payload_end.checked_add(32) != Some(bytes.len()) {
            return Err(DecodeError::MalformedEnvelope);
        }
        let payload_bytes = &bytes[payload_start..payload_end];
        let digest = Sha256::digest(payload_bytes);
        if digest.as_slice() != &bytes[payload_end..] {
            return Err(DecodeError::Integrity);
        }
        let payload: Payload =
            serde_json::from_slice(payload_bytes).map_err(|_| DecodeError::InvalidPayload)?;
        if serde_json::to_vec(&payload).map_err(|_| DecodeError::InvalidPayload)? != payload_bytes {
            return Err(DecodeError::NonCanonicalPayload);
        }
        validate_payload(&payload).map_err(|_| DecodeError::InvalidState)?;
        Ok(Self { payload })
    }

    pub(super) fn stored(&self) -> Result<StoredCheckpoint, ()> {
        let bytes = self.to_bytes()?;
        Ok(StoredCheckpoint {
            seq: self.payload.checkpoint_seq,
            hash: hash_hex(&bytes),
            state_hash: self.payload.state_hash.clone(),
            bytes,
        })
    }

    pub(super) fn to_bytes(&self) -> Result<Vec<u8>, ()> {
        validate_payload(&self.payload)?;
        let payload = serde_json::to_vec(&self.payload).map_err(|_| ())?;
        let total_len = MAGIC
            .len()
            .checked_add(2 + 4)
            .and_then(|size| size.checked_add(payload.len()))
            .and_then(|size| size.checked_add(32))
            .ok_or(())?;
        if total_len > MAX_SERVER_CHECKPOINT_BYTES || payload.len() > u32::MAX as usize {
            return Err(());
        }
        let mut bytes = Vec::with_capacity(total_len);
        bytes.extend_from_slice(MAGIC);
        bytes.extend_from_slice(&VERSION.to_le_bytes());
        bytes.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&payload);
        bytes.extend_from_slice(&Sha256::digest(&payload));
        Ok(bytes)
    }

    pub(super) fn restore(
        &self,
        expected_match_id: &str,
        expected_participants: &[String; EIGHT_PLAYER_SEATS],
        expected_engine_version: &str,
        expected_api_version: &str,
        expected_mod_hash: &str,
        expected_rules_version: &str,
        plugin: ValidatedPlugin,
    ) -> Result<RestoredCheckpoint, ()> {
        if self.payload.match_id != expected_match_id
            || self.payload.participants.as_slice() != expected_participants
            || self.payload.engine_version != expected_engine_version
            || self.payload.api_version != expected_api_version
            || self.payload.mod_hash != expected_mod_hash
            || self.payload.rules_version != expected_rules_version
            || self.payload.engine_version != engine_version()
            || self.payload.api_version != REPLAY_API_VERSION
        {
            return Err(());
        }
        validate_recovery_profile_metadata(
            &self.payload.rules_version,
            &self.payload.replay_prefix,
        )
        .map_err(|_| ())?;
        if self.payload.replay_prefix.mod_hash != self.payload.mod_hash
            || self.payload.replay_prefix.engine_version != self.payload.engine_version
            || self.payload.replay_prefix.api_version != self.payload.api_version
        {
            return Err(());
        }
        let engine_bytes = decode_hex(&self.payload.engine_checkpoint_hex)?;
        if engine_bytes.len() > MAX_MATCH_CHECKPOINT_BYTES {
            return Err(());
        }
        let engine_checkpoint = MatchCheckpoint::from_bytes(&engine_bytes).map_err(|_| ())?;
        engine_checkpoint
            .validate_replay_compatibility(
                self.payload.replay_prefix.schema_version,
                self.payload.replay_prefix.profile_id.as_deref(),
                self.payload.replay_prefix.profile_digest.as_deref(),
            )
            .map_err(|_| ())?;
        let match_state = engine_checkpoint.restore(plugin).map_err(|_| ())?;
        if match_state.state_hash().to_string() != self.payload.state_hash {
            return Err(());
        }
        let participants: [String; EIGHT_PLAYER_SEATS] = self
            .payload
            .participants
            .clone()
            .try_into()
            .map_err(|_| ())?;
        let accepted_command_ids = self
            .payload
            .accepted_command_ids
            .iter()
            .map(|accepted| {
                (
                    accepted.player_id,
                    accepted.command_id.clone(),
                    accepted.server_seq,
                )
            })
            .collect();
        let profiled = self.payload.replay_prefix.schema_version == 3;
        let session = PublicAuthoritativeMatch::from_checkpoint_state(
            self.payload.match_id.clone(),
            participants,
            match_state,
            self.payload.checkpoint_seq,
            self.payload.replay_prefix.clone(),
            accepted_command_ids,
            profiled,
        )
        .map_err(|_| ())?;
        if session.replay() != self.payload.replay_prefix {
            return Err(());
        }
        Ok(RestoredCheckpoint {
            session,
            seq: self.payload.checkpoint_seq,
            spectator_server_seq: self.payload.spectator_server_seq,
            spectator_snapshot: self.payload.spectator_snapshot.clone(),
            spectator_available: self.payload.spectator_available,
        })
    }

    pub(super) fn sequence(&self) -> u64 {
        self.payload.checkpoint_seq
    }

    pub(super) fn replay_prefix(&self) -> &Replay {
        &self.payload.replay_prefix
    }

    pub(super) fn accepted_command_ids(&self) -> &[AcceptedCommandId] {
        &self.payload.accepted_command_ids
    }

    pub(super) fn state_hash(&self) -> &str {
        &self.payload.state_hash
    }
}

pub(super) fn hash_hex(bytes: &[u8]) -> String {
    encode_hex(&Sha256::digest(bytes))
}

fn validate_payload(payload: &Payload) -> Result<(), ()> {
    let seq = usize::try_from(payload.checkpoint_seq).map_err(|_| ())?;
    let state_hash = payload.state_hash.parse::<u64>().map_err(|_| ())?;
    if payload.match_id.is_empty()
        || payload.participants.len() != EIGHT_PLAYER_SEATS
        || payload
            .participants
            .iter()
            .any(|id| id.is_empty() || id.len() > MAX_ID_BYTES || id.chars().any(char::is_control))
        || payload.participants.iter().collect::<BTreeSet<_>>().len() != EIGHT_PLAYER_SEATS
        || seq > MAX_REPLAY_COMMANDS
        || payload.replay_prefix.commands.len() != seq
        || payload.replay_prefix.match_mode != ReplayMatchMode::EightPlayerPublic
        || payload.replay_prefix.final_state_hash.as_deref() != Some(payload.state_hash.as_str())
        || payload.accepted_command_ids.len() != seq
        || payload.spectator_server_seq > payload.checkpoint_seq
        || (!payload.spectator_available && payload.spectator_server_seq != 0)
        || payload.mod_hash.len() != 64
        || !payload
            .mod_hash
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
        || payload.engine_checkpoint_hex.len() > MAX_MATCH_CHECKPOINT_BYTES * 2
        || payload.engine_checkpoint_hex.len() % 2 != 0
    {
        return Err(());
    }
    if payload
        .replay_prefix
        .commands
        .iter()
        .any(|input| input.player_id as usize >= EIGHT_PLAYER_SEATS)
    {
        return Err(());
    }
    if PublicMatchSnapshot::for_spectator(&payload.spectator_snapshot, 0)
        .map_err(|_| ())?
        .snapshot()
        != &payload.spectator_snapshot
    {
        return Err(());
    }
    let mut sequences = BTreeSet::new();
    let mut identities = BTreeSet::new();
    for (index, accepted) in payload.accepted_command_ids.iter().enumerate() {
        if accepted.player_id as usize >= EIGHT_PLAYER_SEATS
            || accepted.command_id.is_empty()
            || accepted.command_id.len() > MAX_ID_BYTES
            || accepted.command_id.chars().any(char::is_control)
            || accepted.server_seq == 0
            || accepted.server_seq > payload.checkpoint_seq
            || accepted.server_seq != index as u64 + 1
            || payload
                .replay_prefix
                .commands
                .get(accepted.server_seq as usize - 1)
                .map(|input| input.player_id)
                != Some(accepted.player_id)
            || !sequences.insert(accepted.server_seq)
            || !identities.insert((accepted.player_id, &accepted.command_id))
        {
            return Err(());
        }
    }
    if sequences.len() != seq
        || (seq > 0 && (!sequences.contains(&1) || !sequences.contains(&(seq as u64))))
        || state_hash.to_string() != payload.state_hash
    {
        return Err(());
    }
    Ok(())
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        encoded.push(HEX[(byte >> 4) as usize] as char);
        encoded.push(HEX[(byte & 0x0f) as usize] as char);
    }
    encoded
}

fn decode_hex(value: &str) -> Result<Vec<u8>, ()> {
    if value.len() % 2 != 0 {
        return Err(());
    }
    value
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let high = hex_nibble(pair[0]).ok_or(())?;
            let low = hex_nibble(pair[1]).ok_or(())?;
            Ok((high << 4) | low)
        })
        .collect()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use engine_core::{Command, PluginData};

    fn reference_plugin() -> ValidatedPlugin {
        let manifest = include_str!("../../../../mods/reference-mod/manifest.json");
        let source_units = [
            include_str!("../../../../mods/reference-mod/units/ember_scout.json"),
            include_str!("../../../../mods/reference-mod/units/stone_warden.json"),
            include_str!("../../../../mods/reference-mod/units/mist_healer.json"),
        ];
        let units: Vec<String> = source_units
            .iter()
            .map(|source| {
                let mut unit: serde_json::Value =
                    serde_json::from_str(source).expect("valid unit JSON");
                unit.as_object_mut().expect("unit object").remove("sprite");
                serde_json::to_string(&unit).expect("gameplay unit JSON")
            })
            .collect();
        let unit_refs: Vec<&str> = units.iter().map(String::as_str).collect();
        let traits = [
            include_str!("../../../../mods/reference-mod/traits/emberkin.json"),
            include_str!("../../../../mods/reference-mod/traits/bulwark.json"),
        ];
        let abilities = [
            include_str!("../../../../mods/reference-mod/abilities/spark_cut.json"),
            include_str!("../../../../mods/reference-mod/abilities/guard_pulse.json"),
            include_str!("../../../../mods/reference-mod/abilities/mist_balm.json"),
        ];
        PluginData::from_json_files(manifest, &unit_refs, &traits, &abilities)
            .expect("reference plugin is valid")
    }

    fn participants() -> [String; EIGHT_PLAYER_SEATS] {
        std::array::from_fn(|seat| format!("player-{seat}"))
    }

    fn spectator_snapshot(session: &PublicAuthoritativeMatch) -> MatchSnapshot {
        PublicMatchSnapshot::for_spectator(&session.snapshot(), 0)
            .expect("spectator projection is safe")
            .snapshot()
            .clone()
    }

    fn restore(
        checkpoint: &AuthoritativeCheckpoint,
        plugin: ValidatedPlugin,
        match_id: &str,
        participants: &[String; EIGHT_PLAYER_SEATS],
        mod_hash: &str,
        rules_version: &str,
    ) -> Result<RestoredCheckpoint, ()> {
        checkpoint.restore(
            match_id,
            participants,
            engine_version(),
            REPLAY_API_VERSION,
            mod_hash,
            rules_version,
            plugin,
        )
    }

    #[test]
    fn eight_player_long_history_checkpoint_restore_benchmark_matches_full_replay() {
        use std::time::Instant;

        const PREFIX_COMMANDS: usize = 4_032;
        const TAIL_COMMANDS: usize = 63;
        const SAMPLES: usize = 10;

        let plugin = reference_plugin();
        let participants = participants();
        let match_id = "checkpoint-eight-player-benchmark";
        let mut history = Vec::with_capacity(PREFIX_COMMANDS + TAIL_COMMANDS);
        history.push((
            "player-0".to_owned(),
            "prefix-1".to_owned(),
            Command::EndShopPhase,
        ));
        for seq in 1..PREFIX_COMMANDS {
            let command = if seq % 2 == 1 {
                Command::LockShop
            } else {
                Command::UnlockShop
            };
            history.push(("player-1".to_owned(), format!("prefix-{seq}"), command));
        }
        let prefix_len = history.len();
        assert_eq!(prefix_len, PREFIX_COMMANDS);
        for offset in 0..TAIL_COMMANDS {
            let command = if offset % 2 == 0 {
                Command::UnlockShop
            } else {
                Command::LockShop
            };
            history.push(("player-1".to_owned(), format!("tail-{offset}"), command));
        }

        let mut uninterrupted = PublicAuthoritativeMatch::new_profiled_eight_player(
            match_id,
            plugin.clone(),
            7,
            participants.clone(),
        )
        .expect("profiled eight-player match constructs");
        let delayed = spectator_snapshot(&uninterrupted);
        for (seq, (participant, command_id, command)) in history[..prefix_len].iter().enumerate() {
            uninterrupted
                .handle_command(participant, command_id, seq as u64, command.clone())
                .expect("prefix command is accepted");
        }
        let checkpoint = AuthoritativeCheckpoint::capture(&uninterrupted, 0, delayed, false)
            .expect("64-command checkpoint captures");
        let stored = checkpoint.stored().expect("checkpoint serializes");
        let expected = {
            let mut session = uninterrupted.clone();
            for (seq, (participant, command_id, command)) in
                history.iter().enumerate().skip(prefix_len)
            {
                session
                    .handle_command(participant, command_id, seq as u64, command.clone())
                    .expect("tail command is accepted");
            }
            session
        };

        let mut checkpoint_samples = Vec::with_capacity(SAMPLES);
        for _ in 0..SAMPLES {
            let started = Instant::now();
            let decoded = AuthoritativeCheckpoint::from_bytes(&stored.bytes)
                .expect("checkpoint integrity is valid");
            let mut recovered = restore(
                &decoded,
                plugin.clone(),
                match_id,
                &participants,
                uninterrupted.mod_hash(),
                &uninterrupted.rules_version(),
            )
            .expect("checkpoint restores");
            for (seq, (participant, command_id, command)) in
                history.iter().enumerate().skip(prefix_len)
            {
                recovered
                    .session
                    .handle_command(participant, command_id, seq as u64, command.clone())
                    .expect("replayed tail command is accepted");
            }
            checkpoint_samples.push(started.elapsed());
            assert_eq!(recovered.session.snapshot(), expected.snapshot());
            assert_eq!(recovered.session.replay(), expected.replay());
        }

        let mut full_replay_samples = Vec::with_capacity(SAMPLES);
        for _ in 0..SAMPLES {
            let started = Instant::now();
            let mut replayed = PublicAuthoritativeMatch::new_profiled_eight_player(
                match_id,
                plugin.clone(),
                7,
                participants.clone(),
            )
            .expect("full replay match constructs");
            for (seq, (participant, command_id, command)) in history.iter().enumerate() {
                replayed
                    .handle_command(participant, command_id, seq as u64, command.clone())
                    .expect("full replay command is accepted");
            }
            full_replay_samples.push(started.elapsed());
            assert_eq!(replayed.snapshot(), expected.snapshot());
            assert_eq!(replayed.replay(), expected.replay());
        }

        checkpoint_samples.sort_unstable();
        full_replay_samples.sort_unstable();
        let checkpoint_p50_us =
            u64::try_from(checkpoint_samples[SAMPLES / 2].as_micros()).unwrap_or(u64::MAX);
        let full_replay_p50_us =
            u64::try_from(full_replay_samples[SAMPLES / 2].as_micros()).unwrap_or(u64::MAX);
        eprintln!(
            "{}",
            serde_json::json!({
                "event": "abu_checkpoint_in_memory_benchmark",
                "seat_count": EIGHT_PLAYER_SEATS,
                "checkpoint_prefix_commands": PREFIX_COMMANDS,
                "checkpoint_tail_commands": TAIL_COMMANDS,
                "full_replay_commands": history.len(),
                "samples": SAMPLES,
                "checkpoint_restore_and_tail_p50_us": checkpoint_p50_us,
                "full_replay_p50_us": full_replay_p50_us,
                "parity": "passed",
                "scope": "in_memory_not_postgresql_startup",
            })
        );
    }

    #[test]
    fn checkpoint_schedule_caps_the_tail_and_captures_match_boundaries() {
        assert!(should_capture_checkpoint(None, 1, false, false));
        assert!(!should_capture_checkpoint(Some(0), 63, false, false));
        assert!(should_capture_checkpoint(Some(0), 64, false, false));
        assert!(!should_capture_checkpoint(Some(64), 65, false, false));
        assert!(should_capture_checkpoint(Some(64), 65, true, false));
        assert!(should_capture_checkpoint(Some(64), 65, false, true));

        assert!(checkpoint_tail_within_bound(64, 127));
        assert!(!checkpoint_tail_within_bound(64, 128));
        assert!(!checkpoint_tail_within_bound(65, 64));
    }

    #[test]
    fn profiled_checkpoint_round_trip_replays_the_same_tail_and_keeps_idempotency_ids() {
        let plugin = reference_plugin();
        let participants = participants();
        let match_id = "checkpoint-profiled";
        let mut original = PublicAuthoritativeMatch::new_profiled_eight_player(
            match_id,
            plugin.clone(),
            7,
            participants.clone(),
        )
        .expect("profiled public match constructs");
        let delayed = spectator_snapshot(&original);
        original
            .handle_command("player-0", "prefix-1", 0, Command::EndShopPhase)
            .expect("prefix command is accepted");
        for seq in 1..64 {
            let command = if seq % 2 == 1 {
                Command::LockShop
            } else {
                Command::UnlockShop
            };
            original
                .handle_command("player-1", &format!("prefix-{seq}"), seq, command)
                .expect("checkpoint prefix command is accepted");
        }
        let rules_version = original.rules_version();
        let mod_hash = original.mod_hash().to_owned();
        let checkpoint = AuthoritativeCheckpoint::capture(&original, 0, delayed.clone(), false)
            .expect("authoritative checkpoint captures");
        let stored = checkpoint.stored().expect("checkpoint encodes");
        let decoded = AuthoritativeCheckpoint::from_bytes(&stored.bytes)
            .expect("checkpoint passes integrity and structure validation");
        let mut recovered = restore(
            &decoded,
            plugin.clone(),
            match_id,
            &participants,
            &mod_hash,
            &rules_version,
        )
        .expect("checkpoint restores");

        assert_eq!(recovered.session.snapshot(), original.snapshot());
        assert_eq!(recovered.session.replay(), original.replay());
        assert_eq!(
            recovered.session.checkpoint_command_ids(),
            original.checkpoint_command_ids()
        );
        assert_eq!(recovered.spectator_server_seq, 0);
        assert_eq!(recovered.spectator_snapshot, delayed);
        assert!(!recovered.spectator_available);
        assert!(matches!(
            recovered
                .session
                .handle_command("player-0", "prefix-1", 64, Command::EndShopPhase),
            Err(crate::SessionError::CommandAlreadyAccepted { server_seq: 1 })
        ));

        for offset in 0..63 {
            let command = if offset % 2 == 0 {
                Command::UnlockShop
            } else {
                Command::LockShop
            };
            let command_id = format!("tail-{offset}");
            let seq = 64 + offset;
            let original_tail = original
                .handle_command("player-1", &command_id, seq, command.clone())
                .expect("original tail command is accepted");
            let recovered_tail = recovered
                .session
                .handle_command("player-1", &command_id, seq, command)
                .expect("recovered tail command is accepted");
            assert_eq!(original_tail.server_seq(), recovered_tail.server_seq());
            assert_eq!(
                serde_json::to_value(original_tail.messages())
                    .expect("original messages serialize"),
                serde_json::to_value(recovered_tail.messages())
                    .expect("recovered messages serialize"),
            );
        }
        assert_eq!(recovered.session.snapshot(), original.snapshot());
        assert_eq!(recovered.session.replay(), original.replay());
    }

    #[test]
    fn round_boundary_checkpoint_preserves_delayed_spectator_projection() {
        let plugin = reference_plugin();
        let participants = participants();
        let match_id = "checkpoint-round-boundary";
        let mut original = PublicAuthoritativeMatch::new_profiled_eight_player(
            match_id,
            plugin.clone(),
            17,
            participants.clone(),
        )
        .expect("profiled public match constructs");
        let before_round = original.snapshot().round;
        for (seq, participant) in participants.iter().enumerate() {
            original
                .handle_command(
                    participant,
                    &format!("round-{seq}"),
                    seq as u64,
                    Command::EndShopPhase,
                )
                .expect("each participant ends the shop phase");
        }
        let current_snapshot = original.snapshot();
        assert!(current_snapshot.round > before_round);
        let mut delayed = current_snapshot.clone();
        delayed.round = before_round;
        delayed.scheduled_pairings.clear();
        let delayed = PublicMatchSnapshot::for_spectator(&delayed, 0)
            .expect("delayed spectator view is safe")
            .snapshot()
            .clone();
        let checkpoint = AuthoritativeCheckpoint::capture(
            &original,
            original.server_seq(),
            delayed.clone(),
            true,
        )
        .expect("round boundary checkpoint captures");
        let stored = checkpoint.stored().expect("checkpoint encodes");
        let decoded =
            AuthoritativeCheckpoint::from_bytes(&stored.bytes).expect("checkpoint validates");
        let restored = restore(
            &decoded,
            plugin,
            match_id,
            &participants,
            original.mod_hash(),
            &original.rules_version(),
        )
        .expect("checkpoint restores");

        assert_eq!(restored.session.snapshot(), current_snapshot);
        assert_eq!(restored.spectator_server_seq, original.server_seq());
        assert_eq!(restored.spectator_snapshot, delayed);
        assert!(restored.spectator_available);
    }

    #[test]
    fn legacy_checkpoint_round_trip_keeps_its_replay_schema() {
        let plugin = reference_plugin();
        let participants = participants();
        let match_id = "checkpoint-legacy";
        let mut original = PublicAuthoritativeMatch::new_legacy_eight_player(
            match_id,
            plugin.clone(),
            11,
            participants.clone(),
        )
        .expect("legacy public match constructs");
        let delayed = spectator_snapshot(&original);
        original
            .handle_command("player-2", "legacy-1", 0, Command::EndShopPhase)
            .expect("legacy command is accepted");
        let checkpoint = AuthoritativeCheckpoint::capture(&original, 0, delayed, false)
            .expect("legacy checkpoint captures");
        let stored = checkpoint.stored().expect("legacy checkpoint encodes");
        let decoded = AuthoritativeCheckpoint::from_bytes(&stored.bytes)
            .expect("legacy checkpoint validates");
        let recovered = restore(
            &decoded,
            plugin,
            match_id,
            &participants,
            original.mod_hash(),
            &original.rules_version(),
        )
        .expect("legacy checkpoint restores");

        assert_eq!(recovered.session.replay().schema_version, 2);
        assert_eq!(recovered.session.snapshot(), original.snapshot());
        assert_eq!(recovered.session.replay(), original.replay());
    }

    #[test]
    fn checkpoint_integrity_and_match_identity_are_checked_before_restore() {
        let plugin = reference_plugin();
        let participants = participants();
        let match_id = "checkpoint-tamper";
        let session = PublicAuthoritativeMatch::new_profiled_eight_player(
            match_id,
            plugin.clone(),
            13,
            participants.clone(),
        )
        .expect("profiled public match constructs");
        let checkpoint =
            AuthoritativeCheckpoint::capture(&session, 0, spectator_snapshot(&session), false)
                .expect("checkpoint captures");
        let stored = checkpoint.stored().expect("checkpoint encodes");
        let mut tampered = stored.bytes.clone();
        tampered[14] ^= 0x01;
        assert!(AuthoritativeCheckpoint::from_bytes(&tampered).is_err());

        assert!(restore(
            &checkpoint,
            plugin,
            "another-match",
            &participants,
            session.mod_hash(),
            &session.rules_version(),
        )
        .is_err());
    }
}
