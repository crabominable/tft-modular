use engine_core::{Command, Event, MatchSnapshot};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Digest;
use std::fmt;

pub const PROTOCOL_VERSION: u16 = 2;
/// Public online transport schema. The loopback protocol remains version 2.
pub const PUBLIC_PROTOCOL_VERSION: u16 = 4;
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
pub const MAX_ID_BYTES: usize = 96;
pub const MAX_VERSION_BYTES: usize = 64;
pub const MAX_ERROR_MESSAGE_BYTES: usize = 2 * 1024;
pub const MAX_SPECTATORS: u8 = 2;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProtocolError {
    FrameTooLarge { actual: usize, max: usize },
    Json(String),
    ExpectedObject,
    MissingType,
    UnknownMessageType(String),
    UnknownField(String),
    UnsupportedVersion(u16),
    EmptyField(&'static str),
    FieldTooLong { field: &'static str, max: usize },
    InvalidFieldCharacters(&'static str),
    InvalidModHash,
    InvalidRuleProfileMetadata,
    InvalidStateHash,
    SnapshotHashMismatch,
    PrivateSnapshotFields,
    PrivateEventFields,
    InvalidPlayerId(u8),
    InvalidSpectatorId(u8),
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FrameTooLarge { actual, max } => {
                write!(f, "frame is too large: {actual} bytes exceeds {max}")
            }
            Self::Json(error) => write!(f, "invalid JSON: {error}"),
            Self::ExpectedObject => write!(f, "message must be a JSON object"),
            Self::MissingType => write!(f, "message type is required"),
            Self::UnknownMessageType(kind) => write!(f, "unknown message type: {kind}"),
            Self::UnknownField(field) => write!(f, "unknown message field: {field}"),
            Self::UnsupportedVersion(version) => {
                write!(f, "unsupported protocol version: {version}")
            }
            Self::EmptyField(field) => write!(f, "{field} must not be empty"),
            Self::FieldTooLong { field, max } => write!(f, "{field} exceeds {max} bytes"),
            Self::InvalidFieldCharacters(field) => write!(f, "{field} contains invalid characters"),
            Self::InvalidModHash => write!(f, "mod_hash must be 64 hexadecimal characters"),
            Self::InvalidRuleProfileMetadata => {
                write!(
                    f,
                    "rule profile id and digest must be valid and provided together"
                )
            }
            Self::InvalidStateHash => write!(f, "state_hash must be an unsigned decimal string"),
            Self::SnapshotHashMismatch => {
                write!(f, "state_hash does not match the included snapshot")
            }
            Self::PrivateSnapshotFields => {
                write!(f, "public snapshot contains private player data")
            }
            Self::PrivateEventFields => {
                write!(f, "public message contains another player's private event")
            }
            Self::InvalidPlayerId(player_id) => {
                write!(f, "player_id must be between 0 and 7, got {player_id}")
            }
            Self::InvalidSpectatorId(spectator_id) => {
                write!(
                    f,
                    "spectator_id must be between 0 and 1, got {spectator_id}"
                )
            }
        }
    }
}

impl std::error::Error for ProtocolError {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Hello {
        protocol_version: u16,
        client_id: String,
        engine_version: String,
        api_version: String,
        mod_hash: String,
        resume_token: Option<String>,
    },
    Command {
        match_id: String,
        command_id: String,
        expected_server_seq: u64,
        command: Command,
    },
    Resync {
        match_id: String,
        after_server_seq: u64,
    },
    Ack {
        match_id: String,
        server_seq: u64,
    },
    Leave {
        match_id: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    HelloAccepted {
        protocol_version: u16,
        match_id: String,
        player_id: u8,
        server_seq: u64,
        mod_hash: String,
        engine_version: String,
        api_version: String,
    },
    MatchUpdate {
        match_id: String,
        server_seq: u64,
        accepted_command_id: Option<String>,
        events: Vec<Event>,
        state_hash: String,
        snapshot: MatchSnapshot,
    },
    ResyncSnapshot {
        match_id: String,
        server_seq: u64,
        snapshot: MatchSnapshot,
    },
    Error {
        code: String,
        message: String,
        retryable: bool,
    },
    MatchEnded {
        match_id: String,
        server_seq: u64,
        winner_player: Option<u8>,
        state_hash: String,
    },
}

/// A public WebSocket connection is authenticated by a one-use ticket before
/// the protocol hello. The ticket is never sent in the URL.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PublicClientMessage {
    Authenticate {
        ticket: String,
    },
    Hello {
        protocol_version: u16,
        engine_version: String,
        api_version: String,
        mod_hash: String,
    },
    Command {
        match_id: String,
        command_id: String,
        expected_server_seq: u64,
        command: Command,
    },
    Resync {
        match_id: String,
        after_server_seq: u64,
    },
    Ack {
        match_id: String,
        server_seq: u64,
    },
    Leave {
        match_id: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ParticipantRole {
    Player { player_id: u8 },
    Spectator { spectator_id: u8 },
}

impl ParticipantRole {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            Self::Player { player_id } => validate_player_id(*player_id),
            Self::Spectator { spectator_id } if *spectator_id < MAX_SPECTATORS => Ok(()),
            Self::Spectator { spectator_id } => {
                Err(ProtocolError::InvalidSpectatorId(*spectator_id))
            }
        }
    }

    pub fn player_id(&self) -> Option<u8> {
        match self {
            Self::Player { player_id } => Some(*player_id),
            Self::Spectator { .. } => None,
        }
    }
}

/// Full engine snapshots contain every player's shop and bench. This wrapper
/// is the only snapshot shape emitted by the public transport: a player sees
/// their own private economy, while everyone else receives public board data.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicMatchSnapshot {
    role: ParticipantRole,
    snapshot: MatchSnapshot,
}

impl PublicMatchSnapshot {
    pub fn for_player(snapshot: &MatchSnapshot, player_id: u8) -> Result<Self, ProtocolError> {
        Self::project(snapshot, ParticipantRole::Player { player_id })
    }

    pub fn for_spectator(
        snapshot: &MatchSnapshot,
        spectator_id: u8,
    ) -> Result<Self, ProtocolError> {
        Self::project(snapshot, ParticipantRole::Spectator { spectator_id })
    }

    fn project(snapshot: &MatchSnapshot, role: ParticipantRole) -> Result<Self, ProtocolError> {
        role.validate()?;
        let viewer_player_id = role.player_id();
        if viewer_player_id
            .is_some_and(|id| !snapshot.players.iter().any(|player| player.player_id == id))
        {
            return Err(ProtocolError::InvalidPlayerId(
                viewer_player_id.expect("checked as Some"),
            ));
        }
        let mut projected = snapshot.clone();
        for player in &mut projected.players {
            if Some(player.player_id) != viewer_player_id {
                player.gold = 0;
                player.xp = 0;
                player.is_shop_locked = false;
                player.shop.clear();
                player.bench.clear();
            }
        }
        projected.state_hash = public_view_hash(&projected)?;
        Ok(Self {
            role,
            snapshot: projected,
        })
    }

    pub fn role(&self) -> &ParticipantRole {
        &self.role
    }

    pub fn snapshot(&self) -> &MatchSnapshot {
        &self.snapshot
    }

    pub fn rule_profile_metadata(&self) -> Option<(&str, &str)> {
        match (
            self.snapshot.rule_profile_id.as_deref(),
            self.snapshot.rule_profile_digest.as_deref(),
        ) {
            (Some(profile_id), Some(profile_digest)) => Some((profile_id, profile_digest)),
            _ => None,
        }
    }

    fn validate(&self) -> Result<(), ProtocolError> {
        self.role.validate()?;
        validate_rule_profile_metadata(
            &self.snapshot.rule_profile_id,
            &self.snapshot.rule_profile_digest,
        )?;
        if let Some(player_id) = self.role.player_id() {
            if !self
                .snapshot
                .players
                .iter()
                .any(|player| player.player_id == player_id)
            {
                return Err(ProtocolError::InvalidPlayerId(player_id));
            }
            if self.snapshot.players.iter().any(|player| {
                player.player_id != player_id
                    && (player.gold != 0
                        || player.xp != 0
                        || player.is_shop_locked
                        || !player.shop.is_empty()
                        || !player.bench.is_empty())
            }) {
                return Err(ProtocolError::PrivateSnapshotFields);
            }
        } else if self.snapshot.players.iter().any(|player| {
            player.gold != 0
                || player.xp != 0
                || player.is_shop_locked
                || !player.shop.is_empty()
                || !player.bench.is_empty()
        }) {
            return Err(ProtocolError::PrivateSnapshotFields);
        }
        if public_view_hash(&self.snapshot)? != self.snapshot.state_hash {
            return Err(ProtocolError::SnapshotHashMismatch);
        }
        Ok(())
    }
}

fn public_view_hash(snapshot: &MatchSnapshot) -> Result<u64, ProtocolError> {
    let mut hash_source = snapshot.clone();
    hash_source.state_hash = 0;
    let mut bytes = b"abu-public-view-v1".to_vec();
    bytes.extend(
        serde_json::to_vec(&hash_source).map_err(|error| ProtocolError::Json(error.to_string()))?,
    );
    let digest = sha2::Sha256::digest(bytes);
    let mut prefix = [0; 8];
    prefix.copy_from_slice(&digest[..8]);
    Ok(u64::from_le_bytes(prefix))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PublicServerMessage {
    HelloAccepted {
        protocol_version: u16,
        match_id: String,
        role: ParticipantRole,
        server_seq: u64,
        mod_hash: String,
        engine_version: String,
        api_version: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rule_profile_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rule_profile_digest: Option<String>,
    },
    MatchUpdate {
        match_id: String,
        server_seq: u64,
        accepted_command_id: Option<String>,
        events: Vec<Event>,
        state_hash: String,
        snapshot: PublicMatchSnapshot,
    },
    ResyncSnapshot {
        match_id: String,
        server_seq: u64,
        snapshot: PublicMatchSnapshot,
    },
    Error {
        code: String,
        message: String,
        retryable: bool,
    },
    MatchEnded {
        match_id: String,
        server_seq: u64,
        winner_player: Option<u8>,
        state_hash: String,
    },
}

impl PublicClientMessage {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            Self::Authenticate { ticket } => validate_id("ticket", ticket),
            Self::Hello {
                protocol_version,
                engine_version,
                api_version,
                mod_hash,
            } => {
                validate_public_version(*protocol_version)?;
                validate_version_text("engine_version", engine_version)?;
                validate_version_text("api_version", api_version)?;
                validate_mod_hash(mod_hash)
            }
            Self::Command {
                match_id,
                command_id,
                ..
            } => {
                validate_id("match_id", match_id)?;
                validate_id("command_id", command_id)
            }
            Self::Resync { match_id, .. }
            | Self::Ack { match_id, .. }
            | Self::Leave { match_id } => validate_id("match_id", match_id),
        }
    }
}

impl PublicServerMessage {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            Self::HelloAccepted {
                protocol_version,
                match_id,
                role,
                mod_hash,
                engine_version,
                api_version,
                rule_profile_id,
                rule_profile_digest,
                ..
            } => {
                validate_public_version(*protocol_version)?;
                validate_id("match_id", match_id)?;
                role.validate()?;
                validate_mod_hash(mod_hash)?;
                validate_version_text("engine_version", engine_version)?;
                validate_version_text("api_version", api_version)?;
                validate_rule_profile_metadata(rule_profile_id, rule_profile_digest)
            }
            Self::MatchUpdate {
                match_id,
                accepted_command_id,
                events,
                state_hash,
                snapshot,
                ..
            } => {
                validate_id("match_id", match_id)?;
                if let Some(command_id) = accepted_command_id {
                    validate_id("accepted_command_id", command_id)?;
                }
                validate_state_hash(state_hash)?;
                if state_hash != &snapshot.snapshot().state_hash.to_string() {
                    return Err(ProtocolError::SnapshotHashMismatch);
                }
                if project_public_events(events, snapshot.role()).as_slice() != events.as_slice() {
                    return Err(ProtocolError::PrivateEventFields);
                }
                snapshot.validate()
            }
            Self::ResyncSnapshot {
                match_id, snapshot, ..
            } => {
                validate_id("match_id", match_id)?;
                snapshot.validate()
            }
            Self::Error { code, message, .. } => {
                validate_id("code", code)?;
                if message.is_empty() {
                    return Err(ProtocolError::EmptyField("message"));
                }
                if message.len() > MAX_ERROR_MESSAGE_BYTES {
                    return Err(ProtocolError::FieldTooLong {
                        field: "message",
                        max: MAX_ERROR_MESSAGE_BYTES,
                    });
                }
                Ok(())
            }
            Self::MatchEnded {
                match_id,
                winner_player,
                state_hash,
                ..
            } => {
                validate_id("match_id", match_id)?;
                if let Some(player_id) = winner_player {
                    validate_player_id(*player_id)?;
                }
                validate_state_hash(state_hash)
            }
        }
    }
}

impl ClientMessage {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            Self::Hello {
                protocol_version,
                client_id,
                engine_version,
                api_version,
                mod_hash,
                resume_token,
            } => {
                validate_version(*protocol_version)?;
                validate_id("client_id", client_id)?;
                validate_version_text("engine_version", engine_version)?;
                validate_version_text("api_version", api_version)?;
                validate_mod_hash(mod_hash)?;
                if let Some(token) = resume_token {
                    validate_id("resume_token", token)?;
                }
            }
            Self::Command {
                match_id,
                command_id,
                ..
            } => {
                validate_id("match_id", match_id)?;
                validate_id("command_id", command_id)?;
            }
            Self::Resync { match_id, .. }
            | Self::Ack { match_id, .. }
            | Self::Leave { match_id } => validate_id("match_id", match_id)?,
        }
        Ok(())
    }
}

impl ServerMessage {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            Self::HelloAccepted {
                protocol_version,
                match_id,
                player_id,
                mod_hash,
                engine_version,
                api_version,
                ..
            } => {
                validate_version(*protocol_version)?;
                validate_id("match_id", match_id)?;
                validate_player_id(*player_id)?;
                validate_mod_hash(mod_hash)?;
                validate_version_text("engine_version", engine_version)?;
                validate_version_text("api_version", api_version)?;
            }
            Self::MatchUpdate {
                match_id,
                accepted_command_id,
                state_hash,
                ..
            } => {
                validate_id("match_id", match_id)?;
                if let Some(command_id) = accepted_command_id {
                    validate_id("accepted_command_id", command_id)?;
                }
                validate_state_hash(state_hash)?;
            }
            Self::ResyncSnapshot { match_id, .. } => validate_id("match_id", match_id)?,
            Self::Error { code, message, .. } => {
                validate_id("code", code)?;
                if message.is_empty() {
                    return Err(ProtocolError::EmptyField("message"));
                }
                if message.len() > MAX_ERROR_MESSAGE_BYTES {
                    return Err(ProtocolError::FieldTooLong {
                        field: "message",
                        max: MAX_ERROR_MESSAGE_BYTES,
                    });
                }
            }
            Self::MatchEnded {
                match_id,
                state_hash,
                winner_player,
                ..
            } => {
                validate_id("match_id", match_id)?;
                if let Some(player_id) = winner_player {
                    validate_player_id(*player_id)?;
                }
                validate_state_hash(state_hash)?;
            }
        }
        Ok(())
    }
}

pub fn encode_client(message: &ClientMessage) -> Result<Vec<u8>, ProtocolError> {
    message.validate()?;
    encode_json(message)
}

pub fn decode_client(bytes: &[u8]) -> Result<ClientMessage, ProtocolError> {
    let value = decode_value(bytes)?;
    check_fields(&value, client_fields)?;
    let message: ClientMessage = serde_json::from_value(value).map_err(json_error)?;
    message.validate()?;
    Ok(message)
}

pub fn encode_server(message: &ServerMessage) -> Result<Vec<u8>, ProtocolError> {
    message.validate()?;
    encode_json(message)
}

pub fn decode_server(bytes: &[u8]) -> Result<ServerMessage, ProtocolError> {
    let value = decode_value(bytes)?;
    check_fields(&value, server_fields)?;
    let message: ServerMessage = serde_json::from_value(value).map_err(json_error)?;
    message.validate()?;
    Ok(message)
}

pub fn encode_public_client(message: &PublicClientMessage) -> Result<Vec<u8>, ProtocolError> {
    message.validate()?;
    encode_json(message)
}

pub fn decode_public_client(bytes: &[u8]) -> Result<PublicClientMessage, ProtocolError> {
    let value = decode_value(bytes)?;
    check_fields(&value, public_client_fields)?;
    let message: PublicClientMessage = serde_json::from_value(value).map_err(json_error)?;
    message.validate()?;
    Ok(message)
}

pub fn encode_public_server(message: &PublicServerMessage) -> Result<Vec<u8>, ProtocolError> {
    message.validate()?;
    encode_json(message)
}

pub fn decode_public_server(bytes: &[u8]) -> Result<PublicServerMessage, ProtocolError> {
    let value = decode_value(bytes)?;
    check_fields(&value, public_server_fields)?;
    let message: PublicServerMessage = serde_json::from_value(value).map_err(json_error)?;
    message.validate()?;
    Ok(message)
}

/// Keep events that can be shared safely with this public participant. Actions
/// that expose purchases, rerolls, XP, or shop locks are visible only to their
/// owning player; spectators receive the same stream with all such actions
/// removed.
pub fn project_public_events(events: &[Event], role: &ParticipantRole) -> Vec<Event> {
    let viewer_player_id = role.player_id();
    events
        .iter()
        .filter(|event| {
            let private_player = match event {
                Event::UnitBought { player_id, .. }
                | Event::UnitUpgraded { player_id, .. }
                | Event::UnitSold { player_id, .. }
                | Event::UnitPlaced { player_id, .. }
                | Event::Rerolled { player_id }
                | Event::BoughtExp { player_id, .. }
                | Event::ShopLocked { player_id }
                | Event::ShopUnlocked { player_id } => Some(*player_id),
                _ => None,
            };
            private_player.is_none() || private_player == viewer_player_id
        })
        .cloned()
        .collect()
}

pub fn validate_test_identity(value: &str) -> Result<(), ProtocolError> {
    validate_id("test_identity", value)
}

fn encode_json<T: Serialize>(message: &T) -> Result<Vec<u8>, ProtocolError> {
    let encoded = serde_json::to_vec(message).map_err(json_error)?;
    ensure_frame_size(encoded.len())?;
    Ok(encoded)
}

fn decode_value(bytes: &[u8]) -> Result<Value, ProtocolError> {
    ensure_frame_size(bytes.len())?;
    serde_json::from_slice(bytes).map_err(json_error)
}

fn ensure_frame_size(actual: usize) -> Result<(), ProtocolError> {
    if actual > MAX_FRAME_BYTES {
        return Err(ProtocolError::FrameTooLarge {
            actual,
            max: MAX_FRAME_BYTES,
        });
    }
    Ok(())
}

fn json_error(error: serde_json::Error) -> ProtocolError {
    ProtocolError::Json(error.to_string())
}

fn check_fields(
    value: &Value,
    allowed_fields: fn(&str) -> &'static [&'static str],
) -> Result<(), ProtocolError> {
    let object = value.as_object().ok_or(ProtocolError::ExpectedObject)?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or(ProtocolError::MissingType)?;
    let allowed = allowed_fields(kind);
    if allowed.is_empty() {
        return Err(ProtocolError::UnknownMessageType(kind.to_string()));
    }
    for field in object.keys() {
        if !allowed.contains(&field.as_str()) {
            return Err(ProtocolError::UnknownField(field.clone()));
        }
    }
    if kind == "command" {
        if let Some(command) = object.get("command") {
            check_command_fields(command)?;
        }
    }
    Ok(())
}

fn check_command_fields(value: &Value) -> Result<(), ProtocolError> {
    let object = value.as_object().ok_or(ProtocolError::ExpectedObject)?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or(ProtocolError::MissingType)?;
    let allowed: &'static [&'static str] = match kind {
        "buy_unit" => &["type", "shop_index"],
        "sell_unit" => &["type", "unit_instance_id"],
        "reroll" | "buy_exp" | "end_shop_phase" | "lock_shop" | "unlock_shop" => &["type"],
        "place_unit" => &["type", "unit_instance_id", "cell"],
        _ => return Err(ProtocolError::UnknownMessageType(kind.to_string())),
    };
    for field in object.keys() {
        if !allowed.contains(&field.as_str()) {
            return Err(ProtocolError::UnknownField(field.clone()));
        }
    }
    Ok(())
}

fn client_fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "hello" => &[
            "type",
            "protocol_version",
            "client_id",
            "engine_version",
            "api_version",
            "mod_hash",
            "resume_token",
        ],
        "command" => &[
            "type",
            "match_id",
            "command_id",
            "expected_server_seq",
            "command",
        ],
        "resync" => &["type", "match_id", "after_server_seq"],
        "ack" => &["type", "match_id", "server_seq"],
        "leave" => &["type", "match_id"],
        _ => &[],
    }
}

fn server_fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "hello_accepted" => &[
            "type",
            "protocol_version",
            "match_id",
            "player_id",
            "server_seq",
            "mod_hash",
            "engine_version",
            "api_version",
        ],
        "match_update" => &[
            "type",
            "match_id",
            "server_seq",
            "accepted_command_id",
            "events",
            "state_hash",
            "snapshot",
        ],
        "resync_snapshot" => &["type", "match_id", "server_seq", "snapshot"],
        "error" => &["type", "code", "message", "retryable"],
        "match_ended" => &[
            "type",
            "match_id",
            "server_seq",
            "winner_player",
            "state_hash",
        ],
        _ => &[],
    }
}

fn public_client_fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "authenticate" => &["type", "ticket"],
        "hello" => &[
            "type",
            "protocol_version",
            "engine_version",
            "api_version",
            "mod_hash",
        ],
        "command" => &[
            "type",
            "match_id",
            "command_id",
            "expected_server_seq",
            "command",
        ],
        "resync" => &["type", "match_id", "after_server_seq"],
        "ack" => &["type", "match_id", "server_seq"],
        "leave" => &["type", "match_id"],
        _ => &[],
    }
}

fn public_server_fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "hello_accepted" => &[
            "type",
            "protocol_version",
            "match_id",
            "role",
            "server_seq",
            "mod_hash",
            "engine_version",
            "api_version",
            "rule_profile_id",
            "rule_profile_digest",
        ],
        "match_update" => &[
            "type",
            "match_id",
            "server_seq",
            "accepted_command_id",
            "events",
            "state_hash",
            "snapshot",
        ],
        "resync_snapshot" => &["type", "match_id", "server_seq", "snapshot"],
        "error" => &["type", "code", "message", "retryable"],
        "match_ended" => &[
            "type",
            "match_id",
            "server_seq",
            "winner_player",
            "state_hash",
        ],
        _ => &[],
    }
}

fn validate_version(version: u16) -> Result<(), ProtocolError> {
    if version != PROTOCOL_VERSION {
        return Err(ProtocolError::UnsupportedVersion(version));
    }
    Ok(())
}

fn validate_public_version(version: u16) -> Result<(), ProtocolError> {
    if version != PUBLIC_PROTOCOL_VERSION {
        return Err(ProtocolError::UnsupportedVersion(version));
    }
    Ok(())
}

fn validate_version_text(field: &'static str, value: &str) -> Result<(), ProtocolError> {
    if value.is_empty() {
        return Err(ProtocolError::EmptyField(field));
    }
    if value.len() > MAX_VERSION_BYTES {
        return Err(ProtocolError::FieldTooLong {
            field,
            max: MAX_VERSION_BYTES,
        });
    }
    Ok(())
}

fn validate_id(field: &'static str, value: &str) -> Result<(), ProtocolError> {
    if value.is_empty() {
        return Err(ProtocolError::EmptyField(field));
    }
    if value.len() > MAX_ID_BYTES {
        return Err(ProtocolError::FieldTooLong {
            field,
            max: MAX_ID_BYTES,
        });
    }
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:~".contains(&byte))
    {
        return Err(ProtocolError::InvalidFieldCharacters(field));
    }
    Ok(())
}

pub fn validate_mod_hash(value: &str) -> Result<(), ProtocolError> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ProtocolError::InvalidModHash);
    }
    Ok(())
}

fn validate_rule_profile_metadata(
    profile_id: &Option<String>,
    profile_digest: &Option<String>,
) -> Result<(), ProtocolError> {
    match (profile_id.as_deref(), profile_digest.as_deref()) {
        (None, None) => Ok(()),
        (Some(profile_id), Some(profile_digest)) => {
            let valid_id = !profile_id.is_empty()
                && profile_id.len() <= 64
                && profile_id.bytes().all(|byte| {
                    byte.is_ascii_lowercase()
                        || byte.is_ascii_digit()
                        || byte == b'-'
                        || byte == b'_'
                })
                && profile_id.as_bytes()[0].is_ascii_alphanumeric()
                && profile_id.as_bytes()[profile_id.len() - 1].is_ascii_alphanumeric();
            let valid_digest = profile_digest.len() == 64
                && profile_digest.bytes().all(|byte| byte.is_ascii_hexdigit());
            if valid_id && valid_digest {
                Ok(())
            } else {
                Err(ProtocolError::InvalidRuleProfileMetadata)
            }
        }
        _ => Err(ProtocolError::InvalidRuleProfileMetadata),
    }
}

fn validate_state_hash(value: &str) -> Result<(), ProtocolError> {
    if value.is_empty() || value.parse::<u64>().is_err() {
        return Err(ProtocolError::InvalidStateHash);
    }
    Ok(())
}

fn validate_player_id(player_id: u8) -> Result<(), ProtocolError> {
    if player_id >= 8 {
        return Err(ProtocolError::InvalidPlayerId(player_id));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use engine_core::Command;

    fn valid_hash() -> String {
        "a".repeat(64)
    }

    #[test]
    fn public_hello_carries_optional_rule_profile_identity() {
        let profiled = PublicServerMessage::HelloAccepted {
            protocol_version: PUBLIC_PROTOCOL_VERSION,
            match_id: "match-1".into(),
            role: ParticipantRole::Player { player_id: 0 },
            server_seq: 0,
            mod_hash: valid_hash(),
            engine_version: "0.1.0".into(),
            api_version: "1.0.0".into(),
            rule_profile_id: Some("abu-legacy-v1".into()),
            rule_profile_digest: Some("b".repeat(64)),
        };
        let bytes = encode_public_server(&profiled).expect("profiled handshake encodes");
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["rule_profile_id"], "abu-legacy-v1");
        assert_eq!(decode_public_server(&bytes).unwrap(), profiled);

        let legacy = PublicServerMessage::HelloAccepted {
            protocol_version: PUBLIC_PROTOCOL_VERSION,
            match_id: "match-legacy".into(),
            role: ParticipantRole::Player { player_id: 1 },
            server_seq: 0,
            mod_hash: valid_hash(),
            engine_version: "0.1.0".into(),
            api_version: "1.0.0".into(),
            rule_profile_id: None,
            rule_profile_digest: None,
        };
        let bytes = encode_public_server(&legacy).expect("legacy handshake encodes");
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(value.get("rule_profile_id").is_none());
        assert!(value.get("rule_profile_digest").is_none());
        assert_eq!(decode_public_server(&bytes).unwrap(), legacy);

        let partial = PublicServerMessage::HelloAccepted {
            protocol_version: PUBLIC_PROTOCOL_VERSION,
            match_id: "match-partial".into(),
            role: ParticipantRole::Player { player_id: 0 },
            server_seq: 0,
            mod_hash: valid_hash(),
            engine_version: "0.1.0".into(),
            api_version: "1.0.0".into(),
            rule_profile_id: Some("abu-legacy-v1".into()),
            rule_profile_digest: None,
        };
        assert!(matches!(
            encode_public_server(&partial),
            Err(ProtocolError::InvalidRuleProfileMetadata)
        ));
    }

    #[test]
    fn client_messages_round_trip_without_losing_command_data() {
        let messages = [
            ClientMessage::Hello {
                protocol_version: PROTOCOL_VERSION,
                client_id: "client-1".into(),
                engine_version: "0.1.0".into(),
                api_version: "1.0.0".into(),
                mod_hash: valid_hash(),
                resume_token: Some("resume-1".into()),
            },
            ClientMessage::Command {
                match_id: "match-1".into(),
                command_id: "command-1".into(),
                expected_server_seq: 42,
                command: Command::BuyUnit { shop_index: 2 },
            },
            ClientMessage::Resync {
                match_id: "match-1".into(),
                after_server_seq: 41,
            },
            ClientMessage::Ack {
                match_id: "match-1".into(),
                server_seq: 42,
            },
            ClientMessage::Leave {
                match_id: "match-1".into(),
            },
        ];

        for message in messages {
            let encoded = encode_client(&message).expect("valid client message encodes");
            assert_eq!(
                decode_client(&encoded).expect("encoded message decodes"),
                message
            );
        }
    }

    #[test]
    fn server_messages_round_trip_with_events_and_errors() {
        let messages = [
            ServerMessage::HelloAccepted {
                protocol_version: PROTOCOL_VERSION,
                match_id: "match-1".into(),
                player_id: 1,
                server_seq: 0,
                mod_hash: valid_hash(),
                engine_version: "0.1.0".into(),
                api_version: "1.0.0".into(),
            },
            ServerMessage::MatchUpdate {
                match_id: "match-1".into(),
                server_seq: 43,
                accepted_command_id: Some("command-1".into()),
                events: Vec::new(),
                state_hash: "123".into(),
                snapshot: serde_json::from_value(serde_json::json!({
                    "phase": "shop",
                    "round": 1,
                    "players": [
                        {
                            "player_id": 0,
                            "hp": 20,
                            "gold": 10,
                            "xp": 0,
                            "level": 1,
                            "shop_ready": false,
                            "shop": [],
                            "bench": [],
                            "board": []
                        },
                        {
                            "player_id": 1,
                            "hp": 20,
                            "gold": 10,
                            "xp": 0,
                            "level": 1,
                            "shop_ready": false,
                            "shop": [],
                            "bench": [],
                            "board": []
                        }
                    ],
                    "state_hash": "123",
                    "winner_player": null,
                    "combat_events": [],
                    "last_combat_result": null
                }))
                .unwrap(),
            },
            ServerMessage::Error {
                code: "stale_sequence".into(),
                message: "resync required".into(),
                retryable: true,
            },
            ServerMessage::MatchEnded {
                match_id: "match-1".into(),
                server_seq: 99,
                winner_player: Some(0),
                state_hash: "456".into(),
            },
        ];

        for message in messages {
            let encoded = encode_server(&message).expect("valid server message encodes");
            assert_eq!(
                decode_server(&encoded).expect("encoded message decodes"),
                message
            );
        }
    }

    #[test]
    fn decoder_rejects_oversized_unknown_and_malformed_messages() {
        assert!(matches!(
            decode_client(&vec![b' '; MAX_FRAME_BYTES + 1]),
            Err(ProtocolError::FrameTooLarge { .. })
        ));
        assert!(
            decode_client(br#"{"type":"ack","match_id":"m","server_seq":1,"extra":true}"#).is_err()
        );
        assert!(decode_client(br#"{"type":"unknown"}"#).is_err());
        assert!(decode_client(
            br#"{"type":"command","match_id":"m","command_id":"c","expected_server_seq":0,"command":{"type":"reroll","extra":true}}"#
        )
        .is_err());
        assert!(decode_client(
            &serde_json::to_vec(&ClientMessage::Hello {
                protocol_version: PROTOCOL_VERSION + 1,
                client_id: "client-1".into(),
                engine_version: "0.1.0".into(),
                api_version: "1.0.0".into(),
                mod_hash: valid_hash(),
                resume_token: None,
            })
            .unwrap()
        )
        .is_err());
        assert!(decode_client(
            &serde_json::to_vec(&ClientMessage::Command {
                match_id: "".into(),
                command_id: "command-1".into(),
                expected_server_seq: 0,
                command: Command::Reroll,
            })
            .unwrap()
        )
        .is_err());
        assert!(encode_client(&ClientMessage::Command {
            match_id: "match-1".into(),
            command_id: "x".repeat(MAX_ID_BYTES + 1),
            expected_server_seq: 0,
            command: Command::Reroll,
        })
        .is_err());
        assert!(decode_client(
            br#"{"type":"command","match_id":"m","command_id":"bad id","expected_server_seq":0,"command":{"type":"reroll"}}"#
        )
        .is_err());
        assert!(decode_client(
            br#"{"type":"command","match_id":"m","command_id":"c","expected_server_seq":0}"#
        )
        .is_err());
        assert!(decode_client(
            &serde_json::to_vec(&ClientMessage::Hello {
                protocol_version: PROTOCOL_VERSION,
                client_id: "client-1".into(),
                engine_version: "0.1.0".into(),
                api_version: "1.0.0".into(),
                mod_hash: "not-a-hash".into(),
                resume_token: None,
            })
            .unwrap()
        )
        .is_err());
        assert!(encode_server(&ServerMessage::HelloAccepted {
            protocol_version: PROTOCOL_VERSION,
            match_id: "match-1".into(),
            player_id: 8,
            server_seq: 0,
            mod_hash: valid_hash(),
            engine_version: "0.1.0".into(),
            api_version: "1.0.0".into(),
        })
        .is_err());
        assert!(encode_server(&ServerMessage::MatchEnded {
            match_id: "match-1".into(),
            server_seq: 1,
            winner_player: Some(8),
            state_hash: "123".into(),
        })
        .is_err());
    }

    #[test]
    fn public_test_identity_validation_uses_the_protocol_id_contract() {
        assert!(validate_test_identity("alice").is_ok());
        assert!(validate_test_identity("").is_err());
        assert!(validate_test_identity("bad identity").is_err());
        assert!(validate_test_identity(&"x".repeat(MAX_ID_BYTES + 1)).is_err());
    }
}
