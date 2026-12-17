use engine_core::{
    engine_version,
    replay::{Replay, ReplayMatchMode, MAX_REPLAY_COMMANDS, REPLAY_API_VERSION},
    Command, CoreError, Match, MatchConfig, MatchSnapshot, Phase, SeatKind, ValidatedPlugin,
    EIGHT_PLAYER_SEATS,
};
use multiplayer_protocol::{ServerMessage, MAX_ID_BYTES};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, PartialEq, Eq)]
pub enum SessionError {
    InvalidParticipants,
    UnknownParticipant,
    SequenceMismatch { expected: u64, actual: u64 },
    CommandAlreadyAccepted { server_seq: u64 },
    Core(CoreError),
    CommandCacheFull,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandOutcome {
    server_seq: u64,
    messages: Vec<ServerMessage>,
}

impl CommandOutcome {
    pub fn server_seq(&self) -> u64 {
        self.server_seq
    }

    pub fn messages(&self) -> &[ServerMessage] {
        &self.messages
    }
}

#[derive(Clone)]
pub struct AuthoritativeMatch {
    match_id: String,
    participants: Vec<String>,
    match_state: Match,
    server_seq: u64,
    accepted: BTreeMap<(u8, String), CommandOutcome>,
    accepted_command_ids: BTreeMap<(u8, String), u64>,
    cache_limit: usize,
    replay: Replay,
}

impl AuthoritativeMatch {
    pub fn new(
        match_id: impl Into<String>,
        plugin: ValidatedPlugin,
        seed: u64,
        participants: [String; 2],
    ) -> Result<Self, SessionError> {
        let participants = participants.to_vec();
        if !valid_participants(&participants, 2) {
            return Err(SessionError::InvalidParticipants);
        }
        Ok(Self::new_inner(
            match_id.into(),
            plugin,
            seed,
            participants,
            MAX_REPLAY_COMMANDS,
            false,
        ))
    }

    /// Create an eight-seat online match. Participants are assigned stable player ids by array order.
    pub fn new_eight_player(
        match_id: impl Into<String>,
        plugin: ValidatedPlugin,
        seed: u64,
        participants: [String; EIGHT_PLAYER_SEATS],
    ) -> Result<Self, SessionError> {
        let participants = participants.to_vec();
        if !valid_participants(&participants, EIGHT_PLAYER_SEATS) {
            return Err(SessionError::InvalidParticipants);
        }
        Ok(Self::new_inner(
            match_id.into(),
            plugin,
            seed,
            participants,
            MAX_REPLAY_COMMANDS,
            true,
        ))
    }

    fn new_inner(
        match_id: String,
        plugin: ValidatedPlugin,
        seed: u64,
        participants: Vec<String>,
        cache_limit: usize,
        eight_player: bool,
    ) -> Self {
        let mod_hash = hex_mod_hash(plugin.mod_hash());
        let (match_state, match_mode) = if eight_player {
            (
                Match::new_eight_player_with_seats(
                    plugin,
                    seed,
                    [SeatKind::Human; EIGHT_PLAYER_SEATS],
                ),
                ReplayMatchMode::EightPlayerPublic,
            )
        } else {
            (
                Match::with_config(plugin, seed, MatchConfig::two_player()),
                ReplayMatchMode::TwoHuman,
            )
        };
        Self {
            match_id,
            participants,
            match_state,
            server_seq: 0,
            accepted: BTreeMap::new(),
            accepted_command_ids: BTreeMap::new(),
            cache_limit,
            replay: Replay::new_with_metadata(seed, mod_hash, engine_version(), REPLAY_API_VERSION)
                .with_match_mode(match_mode),
        }
    }

    pub fn server_seq(&self) -> u64 {
        self.server_seq
    }

    pub fn snapshot(&self) -> MatchSnapshot {
        self.match_state.snapshot()
    }

    pub fn replay(&self) -> Replay {
        self.replay
            .clone()
            .with_final_state_hash(self.match_state.state_hash().to_string())
    }

    pub(crate) fn checkpoint_identity(&self) -> (&str, &[String]) {
        (&self.match_id, &self.participants)
    }

    pub(crate) fn checkpoint_match_state(&self) -> &Match {
        &self.match_state
    }

    pub(crate) fn checkpoint_command_ids(&self) -> Vec<(u8, String, u64)> {
        self.accepted_command_ids
            .iter()
            .map(|((player_id, command_id), server_seq)| {
                (*player_id, command_id.clone(), *server_seq)
            })
            .collect()
    }

    pub(crate) fn from_recovered_state(
        match_id: String,
        participants: [String; EIGHT_PLAYER_SEATS],
        match_state: Match,
        server_seq: u64,
        mut replay: Replay,
        accepted_command_ids: Vec<(u8, String, u64)>,
    ) -> Result<Self, SessionError> {
        let participants = participants.to_vec();
        let state_hash = match_state.state_hash().to_string();
        if !valid_participants(&participants, EIGHT_PLAYER_SEATS)
            || u64::try_from(replay.commands.len()).ok() != Some(server_seq)
            || replay.match_mode != ReplayMatchMode::EightPlayerPublic
            || match_state.rule_profile_metadata().is_some()
            || replay.profile_id.is_some()
            || replay.profile_digest.is_some()
            || accepted_command_ids.len() != replay.commands.len()
            || replay.final_state_hash.as_deref() != Some(state_hash.as_str())
        {
            return Err(SessionError::InvalidParticipants);
        }
        let mut accepted_ids = BTreeMap::new();
        let mut accepted_sequences = BTreeSet::new();
        for (player_id, command_id, command_seq) in accepted_command_ids {
            if player_id as usize >= EIGHT_PLAYER_SEATS
                || command_seq == 0
                || command_seq > server_seq
                || command_id.is_empty()
                || command_id.len() > MAX_ID_BYTES
                || command_id.chars().any(char::is_control)
                || replay
                    .commands
                    .get(command_seq as usize - 1)
                    .map(|entry| entry.player_id)
                    != Some(player_id)
                || !accepted_sequences.insert(command_seq)
                || accepted_ids
                    .insert((player_id, command_id), command_seq)
                    .is_some()
            {
                return Err(SessionError::InvalidParticipants);
            }
        }
        replay.final_state_hash = None;
        Ok(Self {
            match_id,
            participants,
            match_state,
            server_seq,
            accepted: BTreeMap::new(),
            accepted_command_ids: accepted_ids,
            cache_limit: MAX_REPLAY_COMMANDS,
            replay,
        })
    }

    /// Resolve a server-authenticated participant to its stable engine seat.
    pub fn player_id_for(&self, participant_id: &str) -> Option<u8> {
        self.participants
            .iter()
            .position(|participant| participant == participant_id)
            .map(|seat| seat as u8)
    }

    pub fn resync(&self, after_server_seq: u64) -> Option<ServerMessage> {
        (after_server_seq != self.server_seq).then(|| ServerMessage::ResyncSnapshot {
            match_id: self.match_id.clone(),
            server_seq: self.server_seq,
            snapshot: self.match_state.snapshot(),
        })
    }

    pub fn handle_command(
        &mut self,
        participant_id: &str,
        command_id: &str,
        expected_server_seq: u64,
        command: Command,
    ) -> Result<CommandOutcome, SessionError> {
        let player_id = self
            .player_id_for(participant_id)
            .ok_or(SessionError::UnknownParticipant)?;
        let cache_key = (player_id, command_id.to_owned());
        if let Some(outcome) = self.accepted.get(&cache_key) {
            return Ok(outcome.clone());
        }
        if let Some(server_seq) = self.accepted_command_ids.get(&cache_key) {
            return Err(SessionError::CommandAlreadyAccepted {
                server_seq: *server_seq,
            });
        }
        if expected_server_seq != self.server_seq {
            return Err(SessionError::SequenceMismatch {
                expected: expected_server_seq,
                actual: self.server_seq,
            });
        }
        if self.accepted.len() >= self.cache_limit {
            return Err(SessionError::CommandCacheFull);
        }
        let events = self
            .match_state
            .apply(player_id, command.clone())
            .map_err(SessionError::Core)?;
        self.server_seq += 1;
        self.replay.push(player_id, command);
        self.accepted_command_ids
            .insert(cache_key.clone(), self.server_seq);
        let state_hash = self.match_state.state_hash().to_string();
        let mut messages = vec![ServerMessage::MatchUpdate {
            match_id: self.match_id.clone(),
            server_seq: self.server_seq,
            accepted_command_id: Some(command_id.to_owned()),
            events,
            state_hash: state_hash.clone(),
            snapshot: self.match_state.snapshot(),
        }];
        if self.match_state.phase() == Phase::MatchEnd {
            messages.push(ServerMessage::MatchEnded {
                match_id: self.match_id.clone(),
                server_seq: self.server_seq,
                winner_player: self.match_state.winner(),
                state_hash,
            });
        }
        let outcome = CommandOutcome {
            server_seq: self.server_seq,
            messages,
        };
        self.accepted.insert(cache_key, outcome.clone());
        Ok(outcome)
    }

    pub fn mod_hash(&self) -> &str {
        &self.replay.mod_hash
    }
}

fn valid_participants(participants: &[String], expected: usize) -> bool {
    participants.len() == expected
        && participants.iter().all(|participant| {
            !participant.is_empty()
                && participant.len() <= MAX_ID_BYTES
                && !participant.chars().any(char::is_control)
        })
        && participants
            .iter()
            .collect::<std::collections::BTreeSet<_>>()
            .len()
            == expected
}

pub(crate) fn hex_mod_hash(hash: [u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut value = String::with_capacity(64);
    for byte in hash {
        value.push(HEX[(byte >> 4) as usize] as char);
        value.push(HEX[(byte & 0x0f) as usize] as char);
    }
    value
}

pub mod auth;
pub mod local;
pub mod public_server;

#[cfg(test)]
mod tests {
    use super::*;
    use engine_core::{
        replay::run_replay_with_mod_hash, Command, Event, PluginData, ValidatedPlugin,
    };
    use multiplayer_protocol::ServerMessage;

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

    fn new_session() -> AuthoritativeMatch {
        AuthoritativeMatch::new(
            "match-1",
            reference_plugin(),
            7,
            ["alice".into(), "bob".into()],
        )
        .expect("fixture participants are valid")
    }

    #[test]
    fn fixed_participants_own_their_assigned_seats() {
        let mut session = new_session();

        let outcome = session
            .handle_command("bob", "cmd-1", 0, Command::Reroll)
            .expect("assigned participant command is accepted");
        assert_eq!(outcome.server_seq(), 1);
        assert!(matches!(
            outcome.messages()[0],
            ServerMessage::MatchUpdate { .. }
        ));
        assert_eq!(session.server_seq(), 1);
        assert!(matches!(
            session.handle_command("mallory", "cmd-2", 1, Command::Reroll),
            Err(SessionError::UnknownParticipant)
        ));
        assert_eq!(session.server_seq(), 1);
    }

    #[test]
    fn eight_human_seats_keep_server_sequence_and_replay_deterministic_across_rounds() {
        let plugin = reference_plugin();
        let participants = std::array::from_fn(|seat| format!("player-{seat}"));
        let mut first = AuthoritativeMatch::new_eight_player(
            "public-eight",
            plugin.clone(),
            37,
            participants.clone(),
        )
        .expect("eight distinct participant identities");
        let mut second = AuthoritativeMatch::new_eight_player(
            "public-eight",
            plugin.clone(),
            37,
            participants.clone(),
        )
        .expect("same match configuration");

        assert_eq!(first.snapshot().players.len(), EIGHT_PLAYER_SEATS);
        assert_eq!(
            first.replay().match_mode,
            ReplayMatchMode::EightPlayerPublic
        );
        for (seat, participant) in participants.iter().enumerate() {
            assert_eq!(first.player_id_for(participant), Some(seat as u8));
        }

        for round in 0..3 {
            assert_eq!(first.snapshot().phase, Phase::Shop);
            for (seat, participant) in participants.iter().enumerate() {
                let command_id = format!("round-{round}-seat-{seat}");
                let seq = first.server_seq();
                let one = first
                    .handle_command(participant, &command_id, seq, Command::EndShopPhase)
                    .expect("assigned seat can end its shop");
                let two = second
                    .handle_command(participant, &command_id, seq, Command::EndShopPhase)
                    .expect("same command is accepted on replayed session");
                assert_eq!(one, two);
                assert_eq!(one.server_seq(), seq + 1);
                assert_eq!(first.snapshot(), second.snapshot());
                assert_eq!(first.resync(seq), second.resync(seq));
            }
            assert_eq!(first.snapshot().round, round + 2);
        }

        let replay = first.replay();
        let expected_hash = replay
            .final_state_hash
            .as_deref()
            .expect("partial replay records current authoritative hash")
            .parse::<u64>()
            .expect("hash is decimal");
        assert_eq!(replay.commands.len(), 3 * EIGHT_PLAYER_SEATS);
        assert_eq!(first.server_seq(), replay.commands.len() as u64);
        assert_eq!(first.replay(), second.replay());
        assert_eq!(
            run_replay_with_mod_hash(plugin, &replay, &replay.mod_hash)
                .expect("eight-seat command log replays with the same final hash"),
            expected_hash
        );
    }

    #[test]
    fn session_rejects_empty_or_duplicate_participant_ids() {
        assert!(matches!(
            AuthoritativeMatch::new(
                "match-1",
                reference_plugin(),
                7,
                ["alice".into(), "alice".into()],
            ),
            Err(SessionError::InvalidParticipants)
        ));
        assert!(matches!(
            AuthoritativeMatch::new("match-1", reference_plugin(), 7, ["".into(), "bob".into()],),
            Err(SessionError::InvalidParticipants)
        ));
    }

    #[test]
    fn duplicate_command_id_returns_the_original_outcome_without_a_second_transition() {
        let mut session = new_session();
        let first = session
            .handle_command("alice", "cmd-1", 0, Command::Reroll)
            .expect("first command is accepted");
        let retry = session
            .handle_command("alice", "cmd-1", 999, Command::BuyExp)
            .expect("duplicate command returns its original outcome");

        assert_eq!(retry, first);
        assert_eq!(session.server_seq(), 1);
    }

    #[test]
    fn equal_command_ids_from_different_seats_are_independent_commands() {
        let mut session = new_session();
        session
            .handle_command("alice", "same-id", 0, Command::Reroll)
            .expect("seat zero command is accepted");
        let second = session
            .handle_command("bob", "same-id", 1, Command::Reroll)
            .expect("seat one command is independent");

        assert_eq!(second.server_seq(), 2);
        assert_eq!(session.server_seq(), 2);
    }

    #[test]
    fn sequence_mismatch_returns_a_snapshot_without_mutating_the_match() {
        let mut session = new_session();
        session
            .handle_command("alice", "cmd-1", 0, Command::Reroll)
            .expect("first command is accepted");

        assert!(matches!(
            session.handle_command("alice", "cmd-2", 0, Command::BuyExp),
            Err(SessionError::SequenceMismatch {
                expected: 0,
                actual: 1
            })
        ));
        assert!(matches!(
            session.handle_command("alice", "cmd-3", 2, Command::BuyExp),
            Err(SessionError::SequenceMismatch {
                expected: 2,
                actual: 1
            })
        ));
        assert!(matches!(
            session.resync(0),
            Some(ServerMessage::ResyncSnapshot { server_seq: 1, .. })
        ));
        assert!(matches!(
            session.resync(2),
            Some(ServerMessage::ResyncSnapshot { server_seq: 1, .. })
        ));
        assert_eq!(session.resync(1), None);
        assert_eq!(session.server_seq(), 1);
    }

    #[test]
    fn core_rejection_does_not_advance_sequence_or_enter_the_replay() {
        let mut session = new_session();

        assert!(matches!(
            session.handle_command("alice", "cmd-1", 0, Command::BuyUnit { shop_index: 99 }),
            Err(SessionError::Core(_))
        ));
        assert_eq!(session.server_seq(), 0);
        assert!(session.replay().commands.is_empty());
    }

    #[test]
    fn server_emits_match_end_and_exports_a_reproducible_replay() {
        let plugin = reference_plugin();
        let expected_mod_hash = hex_mod_hash(plugin.mod_hash());
        let mut session =
            AuthoritativeMatch::new("match-1", plugin.clone(), 7, ["alice".into(), "bob".into()])
                .expect("fixture participants are valid");
        let shop_index = session.snapshot().players[0]
            .shop
            .iter()
            .position(Option::is_some)
            .expect("opening shop has an offer") as u8;
        let buy = session
            .handle_command("alice", "buy", 0, Command::BuyUnit { shop_index })
            .expect("seat zero buys a unit");
        let events = match &buy.messages()[0] {
            ServerMessage::MatchUpdate { events, .. } => events,
            _ => panic!("accepted command starts with a match update"),
        };
        let instance_id = events
            .iter()
            .find_map(|event| match event {
                Event::UnitBought { instance_id, .. } => Some(*instance_id),
                _ => None,
            })
            .expect("buy event contains its unit instance id");
        let placed = session
            .handle_command(
                "alice",
                "place",
                buy.server_seq(),
                Command::PlaceUnit {
                    unit_instance_id: instance_id,
                    cell: (0, 0),
                },
            )
            .expect("seat zero places the purchased unit");
        let mut next_seq = placed.server_seq();
        let mut saw_match_end = false;
        for round in 0..8 {
            let first = session
                .handle_command(
                    "alice",
                    &format!("alice-end-{round}"),
                    next_seq,
                    Command::EndShopPhase,
                )
                .expect("seat zero ends shop");
            next_seq = first.server_seq();
            let second = session
                .handle_command(
                    "bob",
                    &format!("bob-end-{round}"),
                    next_seq,
                    Command::EndShopPhase,
                )
                .expect("seat one ends shop");
            next_seq = second.server_seq();
            saw_match_end = second
                .messages()
                .iter()
                .any(|message| matches!(message, ServerMessage::MatchEnded { .. }));
            if saw_match_end {
                break;
            }
        }

        assert!(
            saw_match_end,
            "unopposed board must finish within eight rounds"
        );
        let replay = session.replay();
        let final_hash = replay
            .final_state_hash
            .as_deref()
            .expect("server replay includes final hash")
            .parse::<u64>()
            .expect("final hash is decimal");
        assert_eq!(replay.mod_hash, expected_mod_hash);
        assert_eq!(
            run_replay_with_mod_hash(plugin, &replay, &replay.mod_hash)
                .expect("server replay re-executes"),
            final_hash
        );
    }

    #[test]
    fn full_command_cache_fails_closed_but_keeps_existing_retry_available() {
        let mut session = AuthoritativeMatch::new_inner(
            "match-1".into(),
            reference_plugin(),
            7,
            ["alice".into(), "bob".into()].to_vec(),
            1,
            false,
        );
        let first = session
            .handle_command("alice", "cmd-1", 0, Command::Reroll)
            .expect("first command is accepted");

        assert!(matches!(
            session.handle_command("alice", "cmd-2", 1, Command::BuyExp),
            Err(SessionError::CommandCacheFull)
        ));
        assert_eq!(session.server_seq(), 1);
        assert_eq!(session.replay().commands.len(), 1);
        assert_eq!(
            session
                .handle_command("alice", "cmd-1", 0, Command::BuyExp)
                .expect("cached retry remains available"),
            first
        );
    }
}
