//! Replay log: metadata + seed + ordered player commands → reproducible state.
//!
//! Replay import is deliberately stricter than ordinary JSON deserialization:
//! the schema, engine API, and engine version are checked before a command can
//! be executed. The old `mod_id` JSON key remains accepted as an import alias.

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use thiserror::Error;

use crate::command::Command;
use crate::match_state::{
    CoreError, Match, MatchConfig, SeatKind, StateHashVersion, EIGHT_PLAYER_SEATS,
};
use crate::plugin::ValidatedPlugin;
use crate::rng::RngAlgorithm;
use crate::rules::{rule_profile, ValidatedRuleProfile};

/// Historical portable schema whose hash and RNG behavior must remain stable.
pub const REPLAY_HISTORICAL_SCHEMA_VERSION: u32 = 1;
/// Current version for newly written portable replay envelopes.
pub const REPLAY_SCHEMA_VERSION: u32 = 4;
/// Schema used for eight-player schedules and multi-combat round results.
pub const REPLAY_EIGHT_PLAYER_SCHEMA_VERSION: u32 = 2;
/// Schema for replays bound to a validated rule profile.
pub const REPLAY_RULE_PROFILE_SCHEMA_VERSION: u32 = 3;
/// Engine command/API contract recorded in every new replay.
pub const REPLAY_API_VERSION: &str = "1.0.0";
/// Maximum UTF-8 size accepted for a replay envelope.
pub const MAX_REPLAY_JSON_BYTES: usize = 1024 * 1024;
/// Maximum number of player commands in one replay.
pub const MAX_REPLAY_COMMANDS: usize = 4096;
/// Maximum serialized size of one command object.
pub const MAX_REPLAY_COMMAND_BYTES: usize = 16 * 1024;

/// Errors raised while importing or validating a replay.
#[derive(Debug, Error)]
pub enum ReplayError {
    #[error("replay JSON parse error: {0}")]
    Json(#[source] serde_json::Error),
    #[error("unsupported replay schema version {found}; supported version is {supported}")]
    UnsupportedSchemaVersion { found: u32, supported: u32 },
    #[error("incompatible replay engine version '{found}'; current engine is '{supported}'")]
    IncompatibleEngineVersion { found: String, supported: String },
    #[error("incompatible replay API version '{found}'; supported version is '{supported}'")]
    IncompatibleApiVersion { found: String, supported: String },
    #[error("replay is missing mod_hash (legacy payloads may use mod_id)")]
    MissingModHash,
    #[error("portable replay mod_hash must be a 64-character SHA-256 hex string")]
    InvalidModHash { found: String },
    #[error("portable replay is missing engine_version")]
    MissingEngineVersion,
    #[error("portable replay is missing api_version")]
    MissingApiVersion,
    #[error("portable replay is missing final_state_hash")]
    MissingFinalStateHash,
    #[error("eight-player match modes require replay schema version 2")]
    EightPlayerRequiresSchemaTwo,
    #[error("replay schema version 2 requires an eight-player match mode")]
    SchemaTwoRequiresEightPlayerMode,
    #[error("replay schema version 3 requires profile_id and profile_digest")]
    SchemaThreeRequiresProfile,
    #[error("rule profile metadata is only valid in replay schema version 3")]
    ProfileRequiresSchemaThree,
    #[error("unknown replay rule profile '{profile_id}'")]
    UnknownRuleProfile { profile_id: String },
    #[error("replay rule profile digest mismatch for '{profile_id}': expected '{expected}', got '{actual}'")]
    RuleProfileDigestMismatch {
        profile_id: String,
        expected: String,
        actual: String,
    },
    #[error("replay seed is invalid: {0}")]
    InvalidSeed(String),
    #[error("replay mod hash mismatch: expected '{expected}', got '{actual}'")]
    ModHashMismatch { expected: String, actual: String },
    #[error("replay final_state_hash must be a decimal u64 string")]
    InvalidFinalStateHash { found: String },
    #[error("replay final state hash mismatch: expected '{expected}', got '{actual}'")]
    FinalStateHashMismatch { expected: String, actual: String },
    #[error("legacy in-memory replays cannot be serialized; use new_with_metadata plus final_state_hash")]
    LegacyReplayCannotSerialize,
    #[error("run_replay only accepts schema 0 legacy replays; use run_replay_with_mod_hash for portable schemas")]
    LegacyRunRequiresSchemaZero,
    #[error("replay JSON is too large: {actual} bytes exceeds {max}")]
    ReplayTooLarge { actual: usize, max: usize },
    #[error("replay has too many commands: {actual} exceeds {max}")]
    TooManyCommands { actual: usize, max: usize },
    #[error("replay command {index} uses player {player_id}, outside the {match_mode:?} mode's player range ending at {max_player_id}")]
    InvalidPlayerIdForMode {
        index: usize,
        player_id: u8,
        max_player_id: u8,
        match_mode: ReplayMatchMode,
    },
    #[error("replay command {index} is too large: {actual} bytes exceeds {max}")]
    CommandTooLarge {
        index: usize,
        actual: usize,
        max: usize,
    },
    #[error("replay command failed: {0}")]
    Command(#[source] CoreError),
}

impl ReplayError {
    /// Preserve the small part of `serde_json::Error` commonly used by old
    /// callers of `Replay::from_json()`.
    pub fn is_syntax(&self) -> bool {
        matches!(self, Self::Json(error) if error.is_syntax())
    }
}

impl From<serde_json::Error> for ReplayError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

impl From<CoreError> for ReplayError {
    fn from(error: CoreError) -> Self {
        Self::Command(error)
    }
}

/// One logged player input (human seat only in MVP; AI is pure from state).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplayInput {
    pub player_id: u8,
    pub command: Command,
}

/// Seat policy required to reproduce a portable replay.
///
/// Legacy and pre-multiplayer payloads omit this field and therefore retain the
/// original local human-plus-AI behavior.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplayMatchMode {
    #[default]
    Local,
    TwoHuman,
    EightPlayerLocal,
    EightPlayerPublic,
}

impl ReplayMatchMode {
    fn is_local(value: &Self) -> bool {
        *value == Self::Local
    }

    fn is_eight_player(self) -> bool {
        matches!(self, Self::EightPlayerLocal | Self::EightPlayerPublic)
    }

    fn max_command_player_id(self) -> u8 {
        match self {
            Self::Local | Self::EightPlayerLocal => 0,
            Self::TwoHuman => 1,
            Self::EightPlayerPublic => (EIGHT_PLAYER_SEATS - 1) as u8,
        }
    }

    fn create_match(
        self,
        plugin: ValidatedPlugin,
        seed: u64,
        profile: Option<&ValidatedRuleProfile>,
        schema_version: u32,
    ) -> Match {
        // Schema 0 is unversioned and carries no committed final hash, so keep
        // the current in-memory/import behavior. Schema 1 is the first portable
        // contract whose RNG stream and state hash must remain historical.
        let (rng_algorithm, state_hash_version) = match schema_version {
            REPLAY_HISTORICAL_SCHEMA_VERSION => {
                (RngAlgorithm::ModuloV1, StateHashVersion::LegacyV1)
            }
            _ => (RngAlgorithm::RejectionV2, StateHashVersion::CurrentV2),
        };
        let configured = |config| {
            Match::with_compatibility(
                plugin.clone(),
                seed,
                config,
                profile,
                rng_algorithm,
                state_hash_version,
            )
        };
        match self {
            Self::Local => configured(MatchConfig::local()),
            Self::TwoHuman => configured(MatchConfig::two_player()),
            Self::EightPlayerLocal => Match::new_eight_player_with_compatibility(
                plugin,
                seed,
                [
                    SeatKind::Human,
                    SeatKind::Ai,
                    SeatKind::Ai,
                    SeatKind::Ai,
                    SeatKind::Ai,
                    SeatKind::Ai,
                    SeatKind::Ai,
                    SeatKind::Ai,
                ],
                profile,
                rng_algorithm,
                state_hash_version,
            ),
            Self::EightPlayerPublic => Match::new_eight_player_with_compatibility(
                plugin,
                seed,
                [SeatKind::Human; EIGHT_PLAYER_SEATS],
                profile,
                rng_algorithm,
                state_hash_version,
            ),
        }
    }
}

/// Portable replay package for export and deterministic execution.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Replay {
    pub schema_version: u32,
    /// Canonical pack hash, or the legacy manifest id when using `new`.
    pub mod_hash: String,
    /// Exact engine version that produced this command log.
    pub engine_version: String,
    /// Engine command/API compatibility version.
    pub api_version: String,
    #[serde(serialize_with = "serialize_seed")]
    pub seed: u64,
    /// Omitted for legacy-compatible local replays; explicit for online 1v1.
    #[serde(default, skip_serializing_if = "ReplayMatchMode::is_local")]
    pub match_mode: ReplayMatchMode,
    /// Present only for schema-3 profile-bound replays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    /// Canonical SHA-256 digest of the selected profile, present only in schema 3.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_digest: Option<String>,
    pub commands: Vec<ReplayInput>,
    /// Expected resulting state. Optional to preserve old in-memory callers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_state_hash: Option<String>,
    /// Human-facing metadata; never participates in execution or hashing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

/// Wire representation used to accept the pre-metadata `mod_id` payload.
#[derive(Serialize)]
struct ReplayWire {
    schema_version: Option<u32>,
    mod_hash: Option<String>,
    #[serde(alias = "modId")]
    mod_id: Option<String>,
    engine_version: Option<String>,
    api_version: Option<String>,
    seed: serde_json::Value,
    match_mode: Option<ReplayMatchMode>,
    profile_id: Option<String>,
    profile_digest: Option<String>,
    commands: Vec<ReplayInput>,
    #[serde(default)]
    final_state_hash: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
}

impl<'de> Deserialize<'de> for ReplayWire {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ReplayWireVisitor;

        impl<'de> Visitor<'de> for ReplayWireVisitor {
            type Value = ReplayWire;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a replay envelope object with unique known fields")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut schema_version = None;
                let mut mod_hash = None;
                let mut mod_id = None;
                let mut engine_version = None;
                let mut api_version = None;
                let mut seed = None;
                let mut match_mode = None;
                let mut profile_id = None;
                let mut profile_digest = None;
                let mut commands = None;
                let mut final_state_hash: Option<Option<String>> = None;
                let mut created_at: Option<Option<String>> = None;
                let mut seen = std::collections::BTreeSet::new();

                while let Some(key) = map.next_key::<String>()? {
                    let normalized = if key == "modId" {
                        "mod_id"
                    } else {
                        key.as_str()
                    };
                    if !seen.insert(normalized.to_string()) {
                        return Err(de::Error::custom(format!("duplicate replay field '{key}'")));
                    }
                    match normalized {
                        "schema_version" => schema_version = Some(map.next_value()?),
                        "mod_hash" => mod_hash = Some(map.next_value()?),
                        "mod_id" => mod_id = Some(map.next_value()?),
                        "engine_version" => engine_version = Some(map.next_value()?),
                        "api_version" => api_version = Some(map.next_value()?),
                        "seed" => seed = Some(map.next_value()?),
                        "match_mode" => match_mode = Some(map.next_value()?),
                        "profile_id" => profile_id = Some(map.next_value()?),
                        "profile_digest" => profile_digest = Some(map.next_value()?),
                        "commands" => commands = Some(map.next_value()?),
                        "final_state_hash" => final_state_hash = Some(map.next_value()?),
                        "created_at" => created_at = Some(map.next_value()?),
                        _ => {
                            return Err(de::Error::custom(format!("unknown replay field '{key}'")))
                        }
                    }
                }

                Ok(ReplayWire {
                    schema_version,
                    mod_hash,
                    mod_id,
                    engine_version,
                    api_version,
                    seed: seed.ok_or_else(|| de::Error::missing_field("seed"))?,
                    match_mode,
                    profile_id,
                    profile_digest,
                    commands: commands.ok_or_else(|| de::Error::missing_field("commands"))?,
                    final_state_hash: final_state_hash.unwrap_or(None),
                    created_at: created_at.unwrap_or(None),
                })
            }
        }

        deserializer.deserialize_map(ReplayWireVisitor)
    }
}

fn serialize_seed<S>(seed: &u64, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    serializer.serialize_str(&seed.to_string())
}

/// New JSON uses a decimal string. A safe JSON number remains accepted only
/// for schema-0 legacy payloads after the wire envelope has selected that path.
fn parse_seed(value: serde_json::Value, allow_legacy_number: bool) -> Result<u64, String> {
    match value {
        serde_json::Value::String(seed) => seed
            .parse::<u64>()
            .map_err(|_| "must be a decimal u64 string".to_string()),
        serde_json::Value::Number(seed) if allow_legacy_number => seed
            .as_u64()
            .filter(|value| *value <= 9_007_199_254_740_991)
            .ok_or_else(|| "legacy seed must be a safe non-negative integer".to_string()),
        serde_json::Value::Number(_) => {
            Err("schema 1 seed must be a decimal u64 string".to_string())
        }
        _ => Err("must be a decimal u64 string".to_string()),
    }
}

impl Replay {
    /// Construct a replay with current compatibility metadata.
    ///
    /// Legacy constructor retained for old in-memory callers and schema-0 JSON.
    /// New portable replays must use `new_with_metadata` and a final hash.
    pub fn new(seed: u64, mod_id: impl Into<String>) -> Self {
        Self {
            schema_version: 0,
            mod_hash: mod_id.into(),
            engine_version: engine_version().to_string(),
            api_version: REPLAY_API_VERSION.to_string(),
            seed,
            match_mode: ReplayMatchMode::Local,
            profile_id: None,
            profile_digest: None,
            commands: Vec::new(),
            final_state_hash: None,
            created_at: None,
        }
    }

    /// Construct a replay while explicitly choosing all compatibility data.
    pub fn new_with_metadata(
        seed: u64,
        mod_hash: impl Into<String>,
        engine_version: impl Into<String>,
        api_version: impl Into<String>,
    ) -> Self {
        Self {
            schema_version: REPLAY_SCHEMA_VERSION,
            mod_hash: mod_hash.into(),
            engine_version: engine_version.into(),
            api_version: api_version.into(),
            seed,
            match_mode: ReplayMatchMode::Local,
            profile_id: None,
            profile_digest: None,
            commands: Vec::new(),
            final_state_hash: None,
            created_at: None,
        }
    }

    pub fn push(&mut self, player_id: u8, command: Command) {
        self.commands.push(ReplayInput { player_id, command });
    }

    /// Record the seat policy used by the authoritative simulation.
    pub fn with_match_mode(mut self, match_mode: ReplayMatchMode) -> Self {
        self.match_mode = match_mode;
        if self.schema_version != 0 && self.schema_version != REPLAY_RULE_PROFILE_SCHEMA_VERSION {
            self.schema_version = if match_mode.is_eight_player() {
                REPLAY_EIGHT_PLAYER_SCHEMA_VERSION
            } else {
                REPLAY_SCHEMA_VERSION
            };
        }
        self
    }

    /// Opt into schema 3 using a built-in validated profile and its canonical digest.
    pub fn with_rule_profile(mut self, profile: &ValidatedRuleProfile) -> Self {
        self.schema_version = REPLAY_RULE_PROFILE_SCHEMA_VERSION;
        self.profile_id = Some(profile.profile().id.clone());
        self.profile_digest = Some(profile.canonical_digest());
        self
    }

    /// Attach the deterministic result to a completed replay.
    pub fn with_final_state_hash(mut self, final_state_hash: impl Into<String>) -> Self {
        self.final_state_hash = Some(final_state_hash.into());
        self
    }

    /// Attach optional display metadata without affecting replay execution.
    pub fn with_created_at(mut self, created_at: impl Into<String>) -> Self {
        self.created_at = Some(created_at.into());
        self
    }

    /// Validate metadata without resolving a pack.
    pub fn validate(&self) -> Result<(), ReplayError> {
        if !matches!(
            self.schema_version,
            0 | REPLAY_HISTORICAL_SCHEMA_VERSION
                | REPLAY_SCHEMA_VERSION
                | REPLAY_EIGHT_PLAYER_SCHEMA_VERSION
                | REPLAY_RULE_PROFILE_SCHEMA_VERSION
        ) {
            return Err(ReplayError::UnsupportedSchemaVersion {
                found: self.schema_version,
                supported: REPLAY_SCHEMA_VERSION,
            });
        }
        if self.match_mode.is_eight_player()
            && !matches!(
                self.schema_version,
                REPLAY_EIGHT_PLAYER_SCHEMA_VERSION | REPLAY_RULE_PROFILE_SCHEMA_VERSION
            )
        {
            return Err(ReplayError::EightPlayerRequiresSchemaTwo);
        }
        if self.schema_version == REPLAY_EIGHT_PLAYER_SCHEMA_VERSION
            && !self.match_mode.is_eight_player()
        {
            return Err(ReplayError::SchemaTwoRequiresEightPlayerMode);
        }
        match (self.schema_version, &self.profile_id, &self.profile_digest) {
            (REPLAY_RULE_PROFILE_SCHEMA_VERSION, Some(profile_id), Some(profile_digest)) => {
                let profile =
                    rule_profile(profile_id).ok_or_else(|| ReplayError::UnknownRuleProfile {
                        profile_id: profile_id.clone(),
                    })?;
                let expected = profile.canonical_digest();
                if profile_digest != &expected {
                    return Err(ReplayError::RuleProfileDigestMismatch {
                        profile_id: profile_id.clone(),
                        expected,
                        actual: profile_digest.clone(),
                    });
                }
            }
            (REPLAY_RULE_PROFILE_SCHEMA_VERSION, _, _) => {
                return Err(ReplayError::SchemaThreeRequiresProfile)
            }
            (_, None, None) => {}
            _ => return Err(ReplayError::ProfileRequiresSchemaThree),
        }
        let current_engine = engine_version().to_string();
        if self.engine_version != current_engine {
            return Err(ReplayError::IncompatibleEngineVersion {
                found: self.engine_version.clone(),
                supported: current_engine,
            });
        }
        if self.api_version != REPLAY_API_VERSION {
            return Err(ReplayError::IncompatibleApiVersion {
                found: self.api_version.clone(),
                supported: REPLAY_API_VERSION.to_string(),
            });
        }
        if self.mod_hash.trim().is_empty() {
            return Err(ReplayError::MissingModHash);
        }
        if self.schema_version != 0 && !is_sha256_hex(&self.mod_hash) {
            return Err(ReplayError::InvalidModHash {
                found: self.mod_hash.clone(),
            });
        }
        if self.schema_version != 0 && self.final_state_hash.is_none() {
            return Err(ReplayError::MissingFinalStateHash);
        }
        if self.commands.len() > MAX_REPLAY_COMMANDS {
            return Err(ReplayError::TooManyCommands {
                actual: self.commands.len(),
                max: MAX_REPLAY_COMMANDS,
            });
        }
        for (index, input) in self.commands.iter().enumerate() {
            let max_player_id = self.match_mode.max_command_player_id();
            if input.player_id > max_player_id {
                return Err(ReplayError::InvalidPlayerIdForMode {
                    index,
                    player_id: input.player_id,
                    max_player_id,
                    match_mode: self.match_mode,
                });
            }
            let actual = serde_json::to_vec(&input.command)
                .map_err(ReplayError::Json)?
                .len();
            if actual > MAX_REPLAY_COMMAND_BYTES {
                return Err(ReplayError::CommandTooLarge {
                    index,
                    actual,
                    max: MAX_REPLAY_COMMAND_BYTES,
                });
            }
        }
        let serialized = serde_json::to_vec(self).map_err(ReplayError::Json)?;
        if serialized.len() > MAX_REPLAY_JSON_BYTES {
            return Err(ReplayError::ReplayTooLarge {
                actual: serialized.len(),
                max: MAX_REPLAY_JSON_BYTES,
            });
        }
        if let Some(final_state_hash) = &self.final_state_hash {
            if final_state_hash.is_empty() || final_state_hash.parse::<u64>().is_err() {
                return Err(ReplayError::InvalidFinalStateHash {
                    found: final_state_hash.clone(),
                });
            }
        }
        Ok(())
    }

    fn validate_for_plugin(
        &self,
        plugin: &ValidatedPlugin,
        expected_mod_hash: &str,
    ) -> Result<(), ReplayError> {
        self.validate()?;
        if plugin.manifest.api_version != self.api_version {
            return Err(ReplayError::IncompatibleApiVersion {
                found: plugin.manifest.api_version.clone(),
                supported: self.api_version.clone(),
            });
        }
        if self.schema_version != 0 {
            if !is_sha256_hex(expected_mod_hash) {
                return Err(ReplayError::InvalidModHash {
                    found: expected_mod_hash.to_string(),
                });
            }
            let plugin_hash = plugin_hash_hex(plugin);
            if !plugin_hash.eq_ignore_ascii_case(expected_mod_hash) {
                return Err(ReplayError::ModHashMismatch {
                    expected: expected_mod_hash.to_string(),
                    actual: plugin_hash,
                });
            }
        }
        if !self.mod_hash.eq_ignore_ascii_case(expected_mod_hash) {
            return Err(ReplayError::ModHashMismatch {
                expected: expected_mod_hash.to_string(),
                actual: self.mod_hash.clone(),
            });
        }
        Ok(())
    }

    /// Encode this replay for export or storage.
    pub fn to_json(&self) -> Result<String, ReplayError> {
        if self.schema_version == 0 {
            return Err(ReplayError::LegacyReplayCannotSerialize);
        }
        self.validate()?;
        let json = serde_json::to_string_pretty(self).map_err(ReplayError::Json)?;
        if json.as_bytes().len() > MAX_REPLAY_JSON_BYTES {
            return Err(ReplayError::ReplayTooLarge {
                actual: json.as_bytes().len(),
                max: MAX_REPLAY_JSON_BYTES,
            });
        }
        Ok(json)
    }

    /// Decode and validate an exported replay.
    pub fn from_json(json: &str) -> Result<Self, ReplayError> {
        if json.as_bytes().len() > MAX_REPLAY_JSON_BYTES {
            return Err(ReplayError::ReplayTooLarge {
                actual: json.as_bytes().len(),
                max: MAX_REPLAY_JSON_BYTES,
            });
        }
        let wire: ReplayWire = serde_json::from_str(json)?;
        let schema_version = wire.schema_version.unwrap_or(0);
        if !matches!(
            schema_version,
            0 | REPLAY_HISTORICAL_SCHEMA_VERSION
                | REPLAY_SCHEMA_VERSION
                | REPLAY_EIGHT_PLAYER_SCHEMA_VERSION
                | REPLAY_RULE_PROFILE_SCHEMA_VERSION
        ) {
            return Err(ReplayError::UnsupportedSchemaVersion {
                found: schema_version,
                supported: REPLAY_SCHEMA_VERSION,
            });
        }
        let seed = parse_seed(wire.seed, schema_version == 0).map_err(ReplayError::InvalidSeed)?;
        let mod_hash = match (wire.mod_hash, wire.mod_id) {
            (Some(hash), Some(legacy_id)) if hash != legacy_id => {
                return Err(ReplayError::ModHashMismatch {
                    expected: hash,
                    actual: legacy_id,
                });
            }
            (Some(hash), _) => hash,
            (None, Some(hash)) if schema_version == 0 => hash,
            (None, Some(_)) => return Err(ReplayError::MissingModHash),
            (None, None) => return Err(ReplayError::MissingModHash),
        };
        let engine_version = match (schema_version == 0, wire.engine_version) {
            (_, Some(version)) => version,
            (true, None) => engine_version().to_string(),
            (false, None) => return Err(ReplayError::MissingEngineVersion),
        };
        let api_version = match (schema_version == 0, wire.api_version) {
            (_, Some(version)) => version,
            (true, None) => REPLAY_API_VERSION.to_string(),
            (false, None) => return Err(ReplayError::MissingApiVersion),
        };
        let replay = Self {
            schema_version,
            mod_hash,
            engine_version,
            api_version,
            seed,
            match_mode: wire.match_mode.unwrap_or_default(),
            profile_id: wire.profile_id,
            profile_digest: wire.profile_digest,
            commands: wire.commands,
            final_state_hash: wire.final_state_hash,
            created_at: wire.created_at,
        };
        replay.validate()?;
        Ok(replay)
    }

    /// Alias emphasizing that import performs validation, not just parsing.
    pub fn import_json(json: &str) -> Result<Self, ReplayError> {
        Self::from_json(json)
    }
}

impl<'de> Deserialize<'de> for Replay {
    fn deserialize<D>(_deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        Err(serde::de::Error::custom(
            "use Replay::from_json/import_json so replay size and schema limits are enforced",
        ))
    }
}

/// Re-run a command log against a pack identified by its manifest id.
///
/// This keeps the original API working for callers that used `mod_id`.
pub fn run_replay(plugin: ValidatedPlugin, replay: &Replay) -> Result<u64, ReplayError> {
    if replay.schema_version != 0 {
        return Err(ReplayError::LegacyRunRequiresSchemaZero);
    }
    let expected_mod_hash = plugin.manifest.id.clone();
    run_replay_with_mod_hash(plugin, replay, &expected_mod_hash)
}

/// Validate and execute a replay exactly once, returning the resulting match.
/// The WASM boundary uses this match directly instead of applying commands a
/// second time.
pub fn replay_match_with_mod_hash(
    plugin: ValidatedPlugin,
    replay: &Replay,
    expected_mod_hash: &str,
) -> Result<Match, ReplayError> {
    replay.validate_for_plugin(&plugin, expected_mod_hash)?;
    let profile = replay.profile_id.as_deref().and_then(rule_profile);
    let mut m = replay
        .match_mode
        .create_match(plugin, replay.seed, profile, replay.schema_version);
    for input in &replay.commands {
        m.apply(input.player_id, input.command.clone())?;
    }
    let actual = m.state_hash();
    if let Some(expected) = &replay.final_state_hash {
        if expected.parse::<u64>().ok() != Some(actual) {
            return Err(ReplayError::FinalStateHashMismatch {
                expected: expected.clone(),
                actual: actual.to_string(),
            });
        }
    }
    Ok(m)
}

/// Re-run a command log after checking the host-resolved pack's semantic hash.
pub fn run_replay_with_mod_hash(
    plugin: ValidatedPlugin,
    replay: &Replay,
    expected_mod_hash: &str,
) -> Result<u64, ReplayError> {
    Ok(replay_match_with_mod_hash(plugin, replay, expected_mod_hash)?.state_hash())
}

/// Descriptive alias for hosts that want to make the validation boundary
/// explicit at call sites.
pub fn run_replay_checked(
    plugin: ValidatedPlugin,
    replay: &Replay,
    expected_mod_hash: &str,
) -> Result<u64, ReplayError> {
    run_replay_with_mod_hash(plugin, replay, expected_mod_hash)
}

/// Apply a command sequence and return the final hash (test helper shape).
pub fn run_commands(
    plugin: ValidatedPlugin,
    seed: u64,
    cmds: &[(u8, Command)],
) -> Result<u64, CoreError> {
    let mut m = Match::new(plugin, seed);
    for (player_id, cmd) in cmds {
        m.apply(*player_id, cmd.clone())?;
    }
    Ok(m.state_hash())
}

fn engine_version() -> &'static str {
    crate::engine_version()
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn plugin_hash_hex(plugin: &ValidatedPlugin) -> String {
    plugin
        .mod_hash()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ids::DefId;
    use crate::plugin::{Manifest, PluginData, UnitDef, UnitStats, ValidatedPlugin};

    fn tiny_plugin() -> ValidatedPlugin {
        ValidatedPlugin::from_data(PluginData {
            manifest: Manifest {
                id: "t".into(),
                name: "t".into(),
                version: "0.1.0".into(),
                api_version: REPLAY_API_VERSION.into(),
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

    #[test]
    fn replay_run_is_deterministic() {
        let plugin = tiny_plugin();
        let cmds = vec![(0u8, Command::EndShopPhase), (0, Command::EndShopPhase)];
        let h1 = run_commands(plugin.clone(), 99, &cmds).unwrap();
        let h2 = run_commands(plugin, 99, &cmds).unwrap();
        assert_eq!(h1, h2);
    }
}
