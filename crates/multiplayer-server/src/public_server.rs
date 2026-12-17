use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use engine_core::rules::{rule_profile, ValidatedRuleProfile, ABU_LEGACY_V1_ID};
use engine_core::{
    engine_version,
    replay::{Replay, ReplayMatchMode, MAX_REPLAY_COMMANDS, REPLAY_API_VERSION},
    Command, Event, Match, MatchCheckpoint, MatchSnapshot, Phase, SeatKind, ValidatedPlugin,
    EIGHT_PLAYER_SEATS,
};
use multiplayer_protocol::{PublicMatchSnapshot, ServerMessage, MAX_FRAME_BYTES};
use serde::Serialize;
use sha2::Digest;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};
use tokio::sync::{broadcast, Mutex as AsyncMutex, RwLock};
use uuid::Uuid;

use crate::auth::{AuthenticatedIdentity, OidcConfig, OidcError, OidcValidator};
use checkpoint::AuthoritativeCheckpoint;

mod api;
mod checkpoint;
mod ws;

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

const DEFAULT_BIND_ADDR: &str = "127.0.0.1:8788";
const LEGACY_PUBLIC_RULES_VERSION: &str = "abu-public-8-v1";
const PROFILE_RULES_SEPARATOR: char = ':';
const PUBLIC_PROFILE_ID: &str = ABU_LEGACY_V1_ID;
const PUBLIC_PROFILE_DIGEST: &str =
    "70b6f944483e41decd542510e168b3c62c385fcc87622ab0939a00e6ef6b97ec";
pub const PLAYER_RECONNECT_WINDOW_SECONDS: i64 = 120;
pub const SPECTATOR_RECONNECT_WINDOW_SECONDS: i64 = 120;
const MAX_DATABASE_CONNECTIONS: u32 = 20;
const NO_CHECKPOINT_SEQ: u64 = u64::MAX;
const MAX_ACTIVE_MATCHES_FOR_RECOVERY: usize = 256;
const RECOVERY_STARTUP_BUDGET: Duration = Duration::from_secs(30);
const DATABASE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum RecoveryPhase {
    #[default]
    ActiveMatchQuery,
    ActiveMatchLimit,
    MatchMetadata,
    ParticipantRoster,
    CheckpointRestore,
    CheckpointPrefixAudit,
    LegacyReplay,
    CommandLogIntegrity,
    CommandTailQuery,
    TailReplay,
    FinalStateValidation,
    ReconcileConnections,
    RecoveryCommit,
    RuntimePublish,
    Complete,
    StartupTimeout,
}

impl RecoveryPhase {
    fn label(self) -> &'static str {
        match self {
            Self::ActiveMatchQuery => "active_match_query",
            Self::ActiveMatchLimit => "active_match_limit",
            Self::MatchMetadata => "match_metadata",
            Self::ParticipantRoster => "participant_roster",
            Self::CheckpointRestore => "checkpoint_restore",
            Self::CheckpointPrefixAudit => "checkpoint_prefix_audit",
            Self::LegacyReplay => "legacy_replay",
            Self::CommandLogIntegrity => "command_log_integrity",
            Self::CommandTailQuery => "command_tail_query",
            Self::TailReplay => "tail_replay",
            Self::FinalStateValidation => "final_state_validation",
            Self::ReconcileConnections => "reconcile_connections",
            Self::RecoveryCommit => "recovery_commit",
            Self::RuntimePublish => "runtime_publish",
            Self::Complete => "complete",
            Self::StartupTimeout => "startup_timeout",
        }
    }
}

#[derive(Default)]
struct RecoveryTelemetry {
    phase: RecoveryPhase,
    active_matches: usize,
    restored_matches: usize,
    tail_commands_replayed: usize,
}

fn recovery_telemetry_event(
    outcome: &str,
    phase: RecoveryPhase,
    elapsed: Duration,
    active_matches: usize,
    restored_matches: usize,
    tail_commands_replayed: usize,
) -> serde_json::Value {
    serde_json::json!({
        "event": "abu_match_recovery",
        "outcome": outcome,
        "phase": phase.label(),
        "duration_ms": u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
        "active_matches": active_matches,
        "restored_matches": restored_matches,
        "tail_commands_replayed": tail_commands_replayed,
    })
}

fn can_accept_connection(
    role: &str,
    connected: bool,
    reconnect_deadline_us: Option<i64>,
    now_us: i64,
) -> bool {
    if connected {
        return false;
    }
    match role {
        "player" => reconnect_deadline_us.is_none_or(|deadline| now_us < deadline),
        "spectator" => reconnect_deadline_us.is_some_and(|deadline| now_us < deadline),
        _ => false,
    }
}

fn recovery_reconnect_deadline_us(last_seen_us: Option<i64>, now_us: i64) -> i64 {
    match last_seen_us {
        Some(last_seen) if last_seen <= now_us => {
            last_seen.saturating_add(PLAYER_RECONNECT_WINDOW_SECONDS * 1_000_000)
        }
        // Missing or future timestamps cannot extend a reconnect window.
        _ => now_us.saturating_sub(1),
    }
}

/// Deployment inputs for the public service. Secrets are intentionally not
/// exposed through Debug or returned in configuration errors.
pub struct PublicServerConfig {
    pub bind_addr: SocketAddr,
    issuer: String,
    audience: String,
    client_id: String,
    database_url: String,
    allowed_origins: BTreeSet<String>,
    proxy_token: String,
    result_signing_seed: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PublicServerConfigError {
    Missing(Vec<&'static str>),
    Invalid(&'static str),
}

impl std::fmt::Display for PublicServerConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing(fields) => {
                write!(f, "missing public service settings: {}", fields.join(", "))
            }
            Self::Invalid(field) => write!(f, "invalid public service setting: {field}"),
        }
    }
}

impl std::error::Error for PublicServerConfigError {}

impl PublicServerConfig {
    pub fn from_env() -> Result<Self, PublicServerConfigError> {
        let mut missing = Vec::new();
        let matchmaking_enabled = required_env("ABU_PUBLIC_ENABLE_MATCHMAKING", &mut missing);
        if !matchmaking_enabled.eq_ignore_ascii_case("true")
            && !missing.contains(&"ABU_PUBLIC_ENABLE_MATCHMAKING")
        {
            missing.push("ABU_PUBLIC_ENABLE_MATCHMAKING");
        }
        let issuer = required_env("ABU_OIDC_ISSUER", &mut missing);
        let audience = required_env("ABU_OIDC_AUDIENCE", &mut missing);
        let client_id = required_env("ABU_OIDC_CLIENT_ID", &mut missing);
        let database_url = required_env("ABU_DATABASE_URL", &mut missing);
        let allowed_origins = required_env("ABU_ALLOWED_ORIGINS", &mut missing);
        let proxy_token = required_env("ABU_PROXY_TOKEN", &mut missing);
        let result_signing_key = required_env("ABU_RESULT_SIGNING_KEY", &mut missing);
        if !missing.is_empty() {
            return Err(PublicServerConfigError::Missing(missing));
        }

        let bind_addr = env::var("ABU_PUBLIC_BIND_ADDR")
            .unwrap_or_else(|_| DEFAULT_BIND_ADDR.to_owned())
            .parse::<SocketAddr>()
            .map_err(|_| PublicServerConfigError::Invalid("ABU_PUBLIC_BIND_ADDR"))?;
        if !bind_addr.ip().is_loopback() {
            return Err(PublicServerConfigError::Invalid(
                "ABU_PUBLIC_BIND_ADDR must be loopback behind the trusted TLS proxy",
            ));
        }

        let origins = parse_allowed_origins(&allowed_origins)?;
        let result_signing_seed = parse_signing_seed(&result_signing_key)?;
        if proxy_token.len() < 32 {
            return Err(PublicServerConfigError::Invalid(
                "ABU_PROXY_TOKEN must contain at least 32 bytes",
            ));
        }
        if !database_url.starts_with("postgres://") && !database_url.starts_with("postgresql://") {
            return Err(PublicServerConfigError::Invalid("ABU_DATABASE_URL"));
        }
        let ssl_mode = database_url
            .split_once('?')
            .map(|(_, query)| {
                query.split('&').any(|part| {
                    let (name, value) = part.split_once('=').unwrap_or((part, ""));
                    name.eq_ignore_ascii_case("sslmode")
                        && matches!(
                            value.to_ascii_lowercase().as_str(),
                            "require" | "verify-ca" | "verify-full"
                        )
                })
            })
            .unwrap_or(false);
        if !ssl_mode {
            return Err(PublicServerConfigError::Invalid(
                "ABU_DATABASE_URL must set sslmode=require or stronger",
            ));
        }

        Ok(Self {
            bind_addr,
            issuer,
            audience,
            client_id,
            database_url,
            allowed_origins: origins,
            proxy_token,
            result_signing_seed,
        })
    }
}

fn required_env(name: &'static str, missing: &mut Vec<&'static str>) -> String {
    match env::var(name) {
        Ok(value) if !value.trim().is_empty() => value.trim().to_owned(),
        _ => {
            missing.push(name);
            String::new()
        }
    }
}

fn parse_allowed_origins(value: &str) -> Result<BTreeSet<String>, PublicServerConfigError> {
    let mut origins = BTreeSet::new();
    for item in value
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        let url = reqwest::Url::parse(item)
            .map_err(|_| PublicServerConfigError::Invalid("ABU_ALLOWED_ORIGINS"))?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(PublicServerConfigError::Invalid("ABU_ALLOWED_ORIGINS"));
        }
        origins.insert(url.origin().ascii_serialization());
    }
    if origins.is_empty() {
        return Err(PublicServerConfigError::Invalid("ABU_ALLOWED_ORIGINS"));
    }
    Ok(origins)
}

fn parse_signing_seed(value: &str) -> Result<[u8; 32], PublicServerConfigError> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(PublicServerConfigError::Invalid(
            "ABU_RESULT_SIGNING_KEY must be exactly 64 hexadecimal characters",
        ));
    }
    let mut seed = [0u8; 32];
    for (index, pair) in value.as_bytes().chunks_exact(2).enumerate() {
        let high =
            hex_digit(pair[0]).ok_or(PublicServerConfigError::Invalid("ABU_RESULT_SIGNING_KEY"))?;
        let low =
            hex_digit(pair[1]).ok_or(PublicServerConfigError::Invalid("ABU_RESULT_SIGNING_KEY"))?;
        seed[index] = (high << 4) | low;
    }
    Ok(seed)
}

fn hex_digit(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PublicServerStartupError {
    OidcUnavailable,
    DatabaseUnavailable,
    MigrationUnavailable,
    RecoveryUnavailable,
}

impl std::fmt::Display for PublicServerStartupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::OidcUnavailable => write!(f, "public OIDC provider validation failed"),
            Self::DatabaseUnavailable => write!(f, "public PostgreSQL service is unavailable"),
            Self::MigrationUnavailable => write!(f, "public PostgreSQL schema migration failed"),
            Self::RecoveryUnavailable => {
                write!(f, "persisted public match state could not be verified")
            }
        }
    }
}

impl std::error::Error for PublicServerStartupError {}

impl From<OidcError> for PublicServerStartupError {
    fn from(_: OidcError) -> Self {
        Self::OidcUnavailable
    }
}

#[derive(Clone)]
pub struct PublicServerState {
    config: Arc<PublicServerConfig>,
    pool: PgPool,
    validator: OidcValidator,
    plugin: ValidatedPlugin,
    matches: Arc<RwLock<std::collections::BTreeMap<Uuid, Arc<PublicMatchRuntime>>>>,
    result_signing_key: Arc<ed25519_dalek::SigningKey>,
    result_key_id: Arc<String>,
    result_public_key: Arc<[u8; 32]>,
}

impl PublicServerState {
    pub fn bind_addr(&self) -> SocketAddr {
        self.config.bind_addr
    }

    pub fn result_key_id(&self) -> &str {
        self.result_key_id.as_str()
    }

    /// The verification key is public and must be pinned in the web build.
    pub fn result_public_key_hex(&self) -> String {
        hex_bytes(self.result_public_key.as_slice())
    }

    pub async fn connect(
        config: PublicServerConfig,
        plugin: ValidatedPlugin,
    ) -> Result<Self, PublicServerStartupError> {
        let oidc_config = OidcConfig::new(&config.issuer, &config.audience)
            .with_expected_client_id(&config.client_id);
        let validator = OidcValidator::init(oidc_config).await?;
        let pool = PgPoolOptions::new()
            .max_connections(MAX_DATABASE_CONNECTIONS)
            .acquire_timeout(DATABASE_CONNECT_TIMEOUT)
            .connect(&config.database_url)
            .await
            .map_err(|_| PublicServerStartupError::DatabaseUnavailable)?;
        MIGRATOR
            .run(&pool)
            .await
            .map_err(|_| PublicServerStartupError::MigrationUnavailable)?;

        let result_signing_key = Arc::new(ed25519_dalek::SigningKey::from_bytes(
            &config.result_signing_seed,
        ));
        let result_public_key = *result_signing_key.verifying_key().as_bytes();
        let key_digest = sha2::Sha256::digest(result_public_key);
        let result_key_id = format!("abu-ed25519-{}", hex_bytes(&key_digest[..8]));
        let state = Self {
            config: Arc::new(config),
            pool,
            validator,
            plugin,
            matches: Arc::new(RwLock::new(BTreeMap::new())),
            result_signing_key,
            result_key_id: Arc::new(result_key_id),
            result_public_key: Arc::new(result_public_key),
        };
        state.recover_active_matches().await?;
        Ok(state)
    }

    async fn account_id(&self, identity: &AuthenticatedIdentity) -> Result<Uuid, PublicApiError> {
        let row = sqlx::query(
            "INSERT INTO abu_accounts (account_id, issuer, subject) \
             VALUES ($1, $2, $3) \
             ON CONFLICT (issuer, subject) DO UPDATE SET last_seen_at = now() \
             RETURNING account_id, (disabled_at IS NOT NULL) AS is_disabled",
        )
        .bind(Uuid::new_v4())
        .bind(identity.issuer())
        .bind(identity.subject())
        .fetch_one(&self.pool)
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
        let disabled: bool = row
            .try_get("is_disabled")
            .map_err(|_| PublicApiError::Unavailable)?;
        if disabled {
            return Err(PublicApiError::Forbidden);
        }
        row.try_get("account_id")
            .map_err(|_| PublicApiError::Unavailable)
    }

    async fn reserve_proxy_ip(&self, client_ip: IpAddr) -> Result<(), PublicApiError> {
        let requests = sqlx::query_scalar::<_, i64>(
            "INSERT INTO abu_ip_rate_windows (client_ip, action, window_started_at, requests) \
             VALUES ($1, 'ingress', date_trunc('minute', now()), 1) \
             ON CONFLICT (client_ip, action, window_started_at) \
             DO UPDATE SET requests = abu_ip_rate_windows.requests + 1 \
             RETURNING requests",
        )
        .bind(client_ip.to_string())
        .fetch_one(&self.pool)
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
        if requests > 600 {
            return Err(PublicApiError::RateLimited);
        }
        Ok(())
    }

    async fn recover_active_matches(&self) -> Result<(), PublicServerStartupError> {
        let started_at = Instant::now();
        let mut telemetry = RecoveryTelemetry::default();
        let result = match tokio::time::timeout(
            RECOVERY_STARTUP_BUDGET,
            self.recover_active_matches_inner(&mut telemetry),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => {
                telemetry.phase = RecoveryPhase::StartupTimeout;
                Err(PublicServerStartupError::RecoveryUnavailable)
            }
        };
        if result.is_ok() {
            telemetry.phase = RecoveryPhase::Complete;
        }
        eprintln!(
            "{}",
            recovery_telemetry_event(
                if result.is_ok() {
                    "succeeded"
                } else {
                    "failed"
                },
                telemetry.phase,
                started_at.elapsed(),
                telemetry.active_matches,
                telemetry.restored_matches,
                telemetry.tail_commands_replayed,
            )
        );
        result
    }

    async fn recover_active_matches_inner(
        &self,
        telemetry: &mut RecoveryTelemetry,
    ) -> Result<(), PublicServerStartupError> {
        telemetry.phase = RecoveryPhase::ActiveMatchQuery;
        let rows = sqlx::query(
            "SELECT match_id, seed, mod_hash, engine_version, api_version, rules_version, server_seq, \
             spectator_server_seq, state_hash, snapshot, spectator_snapshot, replay, \
             checkpoint_seq, checkpoint_bytes, checkpoint_hash, checkpoint_state_hash \
             FROM abu_matches WHERE status = 'active' ORDER BY created_at LIMIT $1",
        )
        .bind((MAX_ACTIVE_MATCHES_FOR_RECOVERY + 1) as i64)
        .fetch_all(&self.pool)
        .await
        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
        telemetry.active_matches = rows.len();
        telemetry.phase = RecoveryPhase::ActiveMatchLimit;
        if rows.len() > MAX_ACTIVE_MATCHES_FOR_RECOVERY {
            return Err(PublicServerStartupError::RecoveryUnavailable);
        }
        let mut recovered = BTreeMap::new();
        for row in rows {
            telemetry.phase = RecoveryPhase::MatchMetadata;
            let match_id: Uuid = row
                .try_get("match_id")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let seed_bytes: Vec<u8> = row
                .try_get("seed")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let mod_hash: String = row
                .try_get("mod_hash")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let stored_engine: String = row
                .try_get("engine_version")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let stored_api: String = row
                .try_get("api_version")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let stored_rules: String = row
                .try_get("rules_version")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let stored_seq: i64 = row
                .try_get("server_seq")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let delayed_seq: i64 = row
                .try_get("spectator_server_seq")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let stored_hash: String = row
                .try_get("state_hash")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let snapshot_value: serde_json::Value = row
                .try_get("snapshot")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let spectator_value: serde_json::Value = row
                .try_get("spectator_snapshot")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let replay_value: serde_json::Value = row
                .try_get("replay")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let checkpoint_seq_value: Option<i64> = row
                .try_get("checkpoint_seq")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let checkpoint_bytes: Option<Vec<u8>> = row
                .try_get("checkpoint_bytes")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let checkpoint_hash: Option<String> = row
                .try_get("checkpoint_hash")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let checkpoint_state_hash: Option<String> = row
                .try_get("checkpoint_state_hash")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            if seed_bytes.len() != 8
                || stored_seq < 0
                || delayed_seq < 0
                || stored_engine != engine_version()
                || stored_api != REPLAY_API_VERSION
                || mod_hash != crate::hex_mod_hash(self.plugin.mod_hash())
            {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            }
            let seed = u64::from_le_bytes(
                seed_bytes
                    .as_slice()
                    .try_into()
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?,
            );
            let replay_json = serde_json::to_string(&replay_value)
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let replay = Replay::from_json(&replay_json)
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let profile = validate_recovery_profile_metadata(&stored_rules, &replay)
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            if replay.seed != seed
                || replay.mod_hash != mod_hash
                || replay.engine_version != stored_engine
                || replay.api_version != stored_api
                || replay.match_mode != ReplayMatchMode::EightPlayerPublic
                || replay.commands.len() as u64 != stored_seq as u64
                || replay.final_state_hash.as_deref() != Some(stored_hash.as_str())
            {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            }
            telemetry.phase = RecoveryPhase::ParticipantRoster;
            let participants = sqlx::query(
                "SELECT account_id, slot_id FROM abu_match_participants \
                 WHERE match_id = $1 AND role = 'player' ORDER BY slot_id",
            )
            .bind(match_id)
            .fetch_all(&self.pool)
            .await
            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            if participants.len() != EIGHT_PLAYER_SEATS {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            }
            let mut ordered_ids = Vec::with_capacity(EIGHT_PLAYER_SEATS);
            for (expected_slot, participant) in participants.iter().enumerate() {
                let slot: i16 = participant
                    .try_get("slot_id")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let account_id: Uuid = participant
                    .try_get("account_id")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                if slot != expected_slot as i16 {
                    return Err(PublicServerStartupError::RecoveryUnavailable);
                }
                ordered_ids.push(account_id.to_string());
            }
            let participant_ids: [String; EIGHT_PLAYER_SEATS] = ordered_ids
                .try_into()
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let profiled = profile.is_some();
            telemetry.phase = RecoveryPhase::CheckpointRestore;
            let (
                checkpoint_seq,
                mut session,
                mut expected_delayed,
                mut expected_delayed_seq,
                mut delayed_available,
            ) = match (
                checkpoint_seq_value,
                checkpoint_bytes,
                checkpoint_hash,
                checkpoint_state_hash,
            ) {
                (
                    Some(checkpoint_seq),
                    Some(checkpoint_bytes),
                    Some(checkpoint_hash),
                    Some(checkpoint_state_hash),
                ) => {
                    telemetry.phase = RecoveryPhase::CheckpointRestore;
                    if checkpoint_seq < 0
                        || checkpoint_seq > stored_seq
                        || checkpoint::hash_hex(&checkpoint_bytes) != checkpoint_hash.trim()
                    {
                        return Err(PublicServerStartupError::RecoveryUnavailable);
                    }
                    let checkpoint = AuthoritativeCheckpoint::from_bytes(&checkpoint_bytes)
                        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                    let checkpoint_seq_u64 = u64::try_from(checkpoint_seq)
                        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                    let prefix_len = usize::try_from(checkpoint_seq_u64)
                        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                    if checkpoint.sequence() != checkpoint_seq_u64
                        || checkpoint.state_hash() != checkpoint_state_hash
                        || prefix_len > replay.commands.len()
                    {
                        return Err(PublicServerStartupError::RecoveryUnavailable);
                    }
                    telemetry.phase = RecoveryPhase::CheckpointPrefixAudit;
                    let mut expected_prefix = replay.clone();
                    expected_prefix.commands.truncate(prefix_len);
                    expected_prefix.final_state_hash = Some(checkpoint_state_hash.clone());
                    if checkpoint.replay_prefix() != &expected_prefix
                        || profiled != (checkpoint.replay_prefix().schema_version == 3)
                    {
                        return Err(PublicServerStartupError::RecoveryUnavailable);
                    }
                    let accepted_rows = sqlx::query(
                        "SELECT server_seq, account_id, player_id, command_id, command, events, state_hash \
                         FROM abu_match_commands WHERE match_id = $1 AND server_seq <= $2 \
                         ORDER BY server_seq",
                    )
                    .bind(match_id)
                    .bind(checkpoint_seq)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                    let accepted_ids = checkpoint.accepted_command_ids();
                    if accepted_rows.len() != accepted_ids.len()
                        || accepted_rows.len() != prefix_len
                    {
                        return Err(PublicServerStartupError::RecoveryUnavailable);
                    }
                    for (index, (logged, accepted)) in
                        accepted_rows.iter().zip(accepted_ids.iter()).enumerate()
                    {
                        let seq: i64 = logged
                            .try_get("server_seq")
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let account_id: Uuid = logged
                            .try_get("account_id")
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let player_id: i16 = logged
                            .try_get("player_id")
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let command_id: String = logged
                            .try_get("command_id")
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let command_value: serde_json::Value = logged
                            .try_get("command")
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let events_value: serde_json::Value = logged
                            .try_get("events")
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let logged_hash: String = logged
                            .try_get("state_hash")
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let logged_command: Command = serde_json::from_value(command_value)
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let _logged_events: Vec<Event> = serde_json::from_value(events_value)
                            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                        let participant = participant_ids
                            .get(accepted.player_id as usize)
                            .ok_or(PublicServerStartupError::RecoveryUnavailable)?;
                        if seq != index as i64 + 1
                            || accepted.server_seq != seq as u64
                            || accepted.player_id as i16 != player_id
                            || account_id.to_string() != *participant
                            || accepted.command_id != command_id
                            || replay.commands[index].player_id != accepted.player_id
                            || replay.commands[index].command != logged_command
                            || (index + 1 == prefix_len && logged_hash != checkpoint_state_hash)
                        {
                            return Err(PublicServerStartupError::RecoveryUnavailable);
                        }
                    }
                    telemetry.phase = RecoveryPhase::CheckpointRestore;
                    let restored = checkpoint
                        .restore(
                            &match_id.to_string(),
                            &participant_ids,
                            &stored_engine,
                            &stored_api,
                            &mod_hash,
                            &stored_rules,
                            self.plugin.clone(),
                        )
                        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                    if restored.seq != checkpoint_seq_u64 {
                        return Err(PublicServerStartupError::RecoveryUnavailable);
                    }
                    (
                        Some(checkpoint_seq_u64),
                        restored.session,
                        restored.spectator_snapshot,
                        restored.spectator_server_seq,
                        restored.spectator_available,
                    )
                }
                (None, None, None, None) => {
                    telemetry.phase = RecoveryPhase::LegacyReplay;
                    let session = if profiled {
                        PublicAuthoritativeMatch::new_profiled_eight_player(
                            match_id.to_string(),
                            self.plugin.clone(),
                            seed,
                            participant_ids.clone(),
                        )
                    } else {
                        PublicAuthoritativeMatch::new_legacy_eight_player(
                            match_id.to_string(),
                            self.plugin.clone(),
                            seed,
                            participant_ids.clone(),
                        )
                    }
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                    let initial_snapshot = session.snapshot();
                    let initial_delayed = PublicMatchSnapshot::for_spectator(&initial_snapshot, 0)
                        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?
                        .snapshot()
                        .clone();
                    (None, session, initial_delayed, 0, false)
                }
                _ => return Err(PublicServerStartupError::RecoveryUnavailable),
            };
            let checkpoint_start_seq = checkpoint_seq.unwrap_or(0);
            let checkpoint_start_index = usize::try_from(checkpoint_start_seq)
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            if checkpoint_seq.is_some()
                && !checkpoint::checkpoint_tail_within_bound(
                    checkpoint_start_seq,
                    stored_seq as u64,
                )
            {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            }
            telemetry.phase = RecoveryPhase::CommandLogIntegrity;
            let command_count = sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM abu_match_commands WHERE match_id = $1",
            )
            .bind(match_id)
            .fetch_one(&self.pool)
            .await
            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            if command_count != stored_seq {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            }
            telemetry.phase = RecoveryPhase::CommandTailQuery;
            let command_rows = sqlx::query(
                "SELECT server_seq, account_id, player_id, command_id, command, events, state_hash \
                 FROM abu_match_commands WHERE match_id = $1 AND server_seq > $2 \
                   AND server_seq <= $3 ORDER BY server_seq",
            )
            .bind(match_id)
            .bind(i64::try_from(checkpoint_start_seq)
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?)
            .bind(stored_seq)
            .fetch_all(&self.pool)
            .await
            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            if command_rows.len() != replay.commands.len().saturating_sub(checkpoint_start_index) {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            }
            telemetry.phase = RecoveryPhase::TailReplay;
            for (index, input) in replay
                .commands
                .iter()
                .enumerate()
                .skip(checkpoint_start_index)
            {
                let participant_index = usize::from(input.player_id);
                let participant = participant_ids
                    .get(participant_index)
                    .ok_or(PublicServerStartupError::RecoveryUnavailable)?;
                let logged = &command_rows[index - checkpoint_start_index];
                let seq: i64 = logged
                    .try_get("server_seq")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let account_id: Uuid = logged
                    .try_get("account_id")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let player_id: i16 = logged
                    .try_get("player_id")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let command_id: String = logged
                    .try_get("command_id")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let command_json: serde_json::Value = logged
                    .try_get("command")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let events_json: serde_json::Value = logged
                    .try_get("events")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let logged_hash: String = logged
                    .try_get("state_hash")
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let logged_command: Command = serde_json::from_value(command_json)
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let logged_events: Vec<Event> = serde_json::from_value(events_json)
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                if seq != index as i64 + 1
                    || account_id.to_string() != *participant
                    || player_id != input.player_id as i16
                    || command_id.is_empty()
                    || command_id.len() > multiplayer_protocol::MAX_ID_BYTES
                    || command_id.chars().any(char::is_control)
                    || logged_command != input.command
                {
                    return Err(PublicServerStartupError::RecoveryUnavailable);
                }
                let before_snapshot = session.snapshot();
                let outcome = session
                    .handle_command(
                        participant,
                        &command_id,
                        session.server_seq(),
                        input.command.clone(),
                    )
                    .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
                let actual_events = outcome
                    .messages()
                    .iter()
                    .find_map(|message| match message {
                        ServerMessage::MatchUpdate { events, .. } => Some(events.as_slice()),
                        _ => None,
                    })
                    .ok_or(PublicServerStartupError::RecoveryUnavailable)?;
                if actual_events != logged_events.as_slice()
                    || session.snapshot().state_hash.to_string() != logged_hash
                {
                    return Err(PublicServerStartupError::RecoveryUnavailable);
                }
                let after_snapshot = session.snapshot();
                let round_advanced = after_snapshot.round > before_snapshot.round;
                if round_advanced || after_snapshot.phase == Phase::MatchEnd {
                    let mut delayed = after_snapshot;
                    if round_advanced {
                        delayed.round = before_snapshot.round;
                        delayed.scheduled_pairings.clear();
                    }
                    expected_delayed = PublicMatchSnapshot::for_spectator(&delayed, 0)
                        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?
                        .snapshot()
                        .clone();
                    expected_delayed_seq = session.server_seq();
                    delayed_available = true;
                }
                telemetry.tail_commands_replayed =
                    telemetry.tail_commands_replayed.saturating_add(1);
            }
            telemetry.phase = RecoveryPhase::FinalStateValidation;
            let snapshot: MatchSnapshot = serde_json::from_value(snapshot_value)
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let spectator_snapshot: MatchSnapshot = serde_json::from_value(spectator_value)
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let actual_snapshot = session.snapshot();
            if actual_snapshot != snapshot
                || actual_snapshot.state_hash.to_string() != stored_hash
                || session.server_seq() != stored_seq as u64
                || session.replay() != replay
                || spectator_snapshot != expected_delayed
                || delayed_seq as u64 != expected_delayed_seq
                || PublicMatchSnapshot::for_spectator(&spectator_snapshot, 0).is_err()
                || session.checkpoint_command_ids().len() != stored_seq as usize
            {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            }
            telemetry.restored_matches = telemetry.restored_matches.saturating_add(1);
            recovered.insert(
                match_id,
                Arc::new(PublicMatchRuntime::new(
                    session,
                    delayed_seq as u64,
                    spectator_snapshot,
                    delayed_available,
                    checkpoint_seq,
                )),
            );
        }
        telemetry.phase = RecoveryPhase::ReconcileConnections;
        let mut recovery = self
            .pool
            .begin()
            .await
            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
        let now_us = sqlx::query_scalar::<_, i64>(
            "SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::BIGINT",
        )
        .fetch_one(&mut *recovery)
        .await
        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
        let connected_players = sqlx::query(
            "SELECT p.match_id, p.account_id, \
             CASE WHEN p.last_seen_at IS NULL THEN NULL \
                  ELSE floor(EXTRACT(EPOCH FROM p.last_seen_at) * 1000000)::BIGINT END \
                  AS last_seen_us \
             FROM abu_match_participants p \
             JOIN abu_matches m USING (match_id) \
             WHERE m.status = 'active' AND p.role = 'player' AND p.connected \
             FOR UPDATE OF p",
        )
        .fetch_all(&mut *recovery)
        .await
        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
        for row in connected_players {
            let match_id: Uuid = row
                .try_get("match_id")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let account_id: Uuid = row
                .try_get("account_id")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let last_seen_us: Option<i64> = row
                .try_get("last_seen_us")
                .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            let deadline_us = recovery_reconnect_deadline_us(last_seen_us, now_us);
            let reset = sqlx::query(
                "UPDATE abu_match_participants SET connected = FALSE, connection_id = NULL, \
                 last_seen_at = NULL, reconnect_deadline = \
                     to_timestamp($3::double precision / 1000000.0) \
                 WHERE match_id = $1 AND account_id = $2 AND role = 'player' \
                   AND connected = TRUE",
            )
            .bind(match_id)
            .bind(account_id)
            .bind(deadline_us)
            .execute(&mut *recovery)
            .await
            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
            if reset.rows_affected() != 1 {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            }
        }
        sqlx::query(
            "DELETE FROM abu_match_participants AS participant \
             USING abu_matches AS m \
             WHERE m.match_id = participant.match_id AND m.status = 'active' \
               AND participant.role = 'spectator' AND participant.connected = FALSE \
               AND (participant.reconnect_deadline IS NULL \
                    OR participant.reconnect_deadline <= clock_timestamp())",
        )
        .execute(&mut *recovery)
        .await
        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
        sqlx::query(
            "UPDATE abu_match_participants SET connected = FALSE, connection_id = NULL, \
             last_seen_at = NULL, \
             reconnect_deadline = CASE \
                 WHEN role = 'spectator' AND connected = TRUE \
                 THEN clock_timestamp() + \
                      ($1::double precision * interval '1 second') \
                 ELSE reconnect_deadline END \
             WHERE match_id IN (SELECT match_id FROM abu_matches WHERE status = 'active') \
               AND (role = 'spectator' OR connected = FALSE)",
        )
        .bind(SPECTATOR_RECONNECT_WINDOW_SECONDS)
        .execute(&mut *recovery)
        .await
        .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
        telemetry.phase = RecoveryPhase::RecoveryCommit;
        recovery
            .commit()
            .await
            .map_err(|_| PublicServerStartupError::RecoveryUnavailable)?;
        telemetry.phase = RecoveryPhase::RuntimePublish;
        *self.matches.write().await = recovered;
        Ok(())
    }

    pub(super) async fn apply_public_command(
        &self,
        match_id: Uuid,
        runtime: &PublicMatchRuntime,
        account_id: Uuid,
        player_id: u8,
        command_id: &str,
        expected_server_seq: u64,
        command: Command,
    ) -> Result<Vec<ServerMessage>, PublicApiError> {
        let mut session = runtime.session.lock().await;
        if sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM abu_match_commands \
             WHERE match_id = $1 AND account_id = $2 AND command_id = $3)",
        )
        .bind(match_id)
        .bind(account_id)
        .bind(command_id)
        .fetch_one(&self.pool)
        .await
        .map_err(|_| PublicApiError::Unavailable)?
        {
            let snapshot = session.snapshot();
            let seq = session.server_seq();
            let hash = snapshot.state_hash.to_string();
            return Ok(vec![ServerMessage::MatchUpdate {
                match_id: match_id.to_string(),
                server_seq: seq,
                accepted_command_id: Some(command_id.to_owned()),
                events: Vec::new(),
                state_hash: hash,
                snapshot,
            }]);
        }

        let session_backup = session.clone();
        let snapshot_before = session.snapshot();
        let seq_before = session.server_seq();
        let outcome = match session.handle_command(
            &account_id.to_string(),
            command_id,
            expected_server_seq,
            command.clone(),
        ) {
            Ok(outcome) => outcome,
            Err(crate::SessionError::SequenceMismatch { .. }) => {
                *session = session_backup.clone();
                let snapshot = session.snapshot();
                let seq = session.server_seq();
                return Ok(vec![
                    ServerMessage::Error {
                        code: "stale_sequence".to_owned(),
                        message: "authoritative sequence has advanced".to_owned(),
                        retryable: true,
                    },
                    ServerMessage::ResyncSnapshot {
                        match_id: match_id.to_string(),
                        server_seq: seq,
                        snapshot,
                    },
                ]);
            }
            Err(crate::SessionError::CommandAlreadyAccepted { server_seq }) => {
                *session = session_backup.clone();
                let snapshot = session.snapshot();
                let seq = session.server_seq();
                return Ok(vec![
                    ServerMessage::Error {
                        code: "command_already_accepted".to_owned(),
                        message: format!(
                            "command was already accepted at server sequence {server_seq}"
                        ),
                        retryable: true,
                    },
                    ServerMessage::ResyncSnapshot {
                        match_id: match_id.to_string(),
                        server_seq: seq,
                        snapshot,
                    },
                ]);
            }
            Err(crate::SessionError::Core(_)) => {
                *session = session_backup.clone();
                return Ok(vec![server_error(
                    "command_rejected",
                    "command was rejected by the game rules",
                    false,
                )]);
            }
            Err(crate::SessionError::CommandCacheFull) => {
                *session = session_backup.clone();
                return Ok(vec![server_error(
                    "command_cache_full",
                    "command retry cache is full",
                    true,
                )]);
            }
            Err(_) => {
                *session = session_backup.clone();
                return Ok(vec![server_error(
                    "participant_forbidden",
                    "participant is not assigned to this match",
                    false,
                )]);
            }
        };
        if outcome.server_seq() == seq_before {
            return Ok(outcome.messages().to_vec());
        }

        let snapshot_after = session.snapshot();
        let state_hash = snapshot_after.state_hash.to_string();
        let round_advanced = snapshot_after.round > snapshot_before.round;
        let finished = snapshot_after.phase == Phase::MatchEnd;
        let spectator_update = if round_advanced || finished {
            let mut delayed = snapshot_after.clone();
            if round_advanced {
                delayed.round = snapshot_before.round;
                delayed.scheduled_pairings.clear();
            }
            let safe = PublicMatchSnapshot::for_spectator(&delayed, 0)
                .map_err(|_| {
                    *session = session_backup.clone();
                    PublicApiError::Internal
                })?
                .snapshot()
                .clone();
            Some(DelayedUpdate {
                server_seq: outcome.server_seq(),
                snapshot: safe,
            })
        } else {
            None
        };
        let last_checkpoint_seq = runtime.checkpoint_seq();
        let checkpoint_due = checkpoint::should_capture_checkpoint(
            last_checkpoint_seq,
            outcome.server_seq(),
            round_advanced,
            finished,
        );
        let stored_checkpoint = if checkpoint_due {
            let (delayed_seq, delayed_snapshot, delayed_available) =
                if let Some(update) = spectator_update.as_ref() {
                    (update.server_seq, update.snapshot.clone(), true)
                } else {
                    let delayed = runtime.delayed.read().await;
                    (
                        delayed.server_seq,
                        delayed.snapshot.clone(),
                        delayed.available,
                    )
                };
            match AuthoritativeCheckpoint::capture(
                &session,
                delayed_seq,
                delayed_snapshot,
                delayed_available,
            )
            .and_then(|checkpoint| checkpoint.stored())
            {
                Ok(checkpoint)
                    if checkpoint.seq == outcome.server_seq()
                        && checkpoint.state_hash == state_hash =>
                {
                    Some(checkpoint)
                }
                _ => {
                    *session = session_backup;
                    return Err(PublicApiError::Internal);
                }
            }
        } else {
            None
        };
        let checkpoint_seq_db = match stored_checkpoint
            .as_ref()
            .map(|checkpoint| i64::try_from(checkpoint.seq))
            .transpose()
        {
            Ok(seq) => seq,
            Err(_) => {
                *session = session_backup;
                return Err(PublicApiError::Internal);
            }
        };
        let snapshot_json = serde_json::to_value(&snapshot_after).map_err(|_| {
            *session = session_backup.clone();
            PublicApiError::Internal
        })?;
        let replay_json = serde_json::to_value(session.replay()).map_err(|_| {
            *session = session_backup.clone();
            PublicApiError::Internal
        })?;
        let signed_result = if finished {
            let replay_meta = session.replay();
            let profile_metadata = session.profile_metadata();
            let rules_version = profile_metadata
                .map(|(profile_id, _)| profile_id.to_owned())
                .unwrap_or_else(|| session.rules_version());
            let envelope = SignedResultEnvelope {
                schema_version: if profile_metadata.is_some() { 2 } else { 1 },
                match_id,
                engine_version: engine_version(),
                api_version: REPLAY_API_VERSION,
                rules_version: &rules_version,
                profile_id: profile_metadata.map(|(profile_id, _)| profile_id),
                profile_digest: profile_metadata.map(|(_, digest)| digest),
                seed: replay_meta.seed,
                mod_hash: session.mod_hash(),
                content_hash: None,
                final_state_hash: &state_hash,
                replay: &replay_json,
            };
            let payload = serde_json::to_vec(&envelope).map_err(|_| {
                *session = session_backup.clone();
                PublicApiError::Internal
            })?;
            use ed25519_dalek::Signer;
            let signature = self.result_signing_key.sign(&payload).to_bytes().to_vec();
            Some((payload, signature))
        } else {
            None
        };
        let spectator_json = spectator_update
            .as_ref()
            .map(|update| {
                serde_json::to_value(&update.snapshot).map_err(|_| {
                    *session = session_backup.clone();
                    PublicApiError::Internal
                })
            })
            .transpose()?;
        let events = outcome
            .messages()
            .iter()
            .find_map(|message| match message {
                ServerMessage::MatchUpdate { events, .. } => Some(events.clone()),
                _ => None,
            })
            .unwrap_or_default();
        let command_json = serde_json::to_value(&command).map_err(|_| {
            *session = session_backup.clone();
            PublicApiError::Internal
        })?;
        let events_json = serde_json::to_value(&events).map_err(|_| {
            *session = session_backup.clone();
            PublicApiError::Internal
        })?;
        let status = if finished { "finished" } else { "active" };
        let seq_after_db = i64::try_from(outcome.server_seq()).map_err(|_| {
            *session = session_backup.clone();
            PublicApiError::Internal
        })?;
        let seq_before_db = i64::try_from(seq_before).map_err(|_| {
            *session = session_backup.clone();
            PublicApiError::Internal
        })?;
        let mut transaction = self.pool.begin().await.map_err(|_| {
            *session = session_backup.clone();
            PublicApiError::Unavailable
        })?;
        let update_result = sqlx::query(
            "UPDATE abu_matches SET \
             status = $2, server_seq = $3, \
             spectator_server_seq = CASE WHEN $4 THEN $3 ELSE spectator_server_seq END, \
             state_hash = $5, snapshot = $6, \
             spectator_snapshot = CASE WHEN $4 THEN $7 ELSE spectator_snapshot END, \
             replay = $8, \
             checkpoint_seq = COALESCE($16, checkpoint_seq), \
             checkpoint_bytes = COALESCE($17, checkpoint_bytes), \
             checkpoint_hash = COALESCE($18, checkpoint_hash), \
             checkpoint_state_hash = COALESCE($19, checkpoint_state_hash), \
             result_payload = CASE WHEN $11 THEN $12 ELSE result_payload END, \
             result_signature = CASE WHEN $11 THEN $13 ELSE result_signature END, \
             result_key_id = CASE WHEN $11 THEN $14 ELSE result_key_id END, \
             result_public_key = CASE WHEN $11 THEN $15 ELSE result_public_key END, \
             planning_deadline = CASE WHEN $2 = 'finished' THEN NULL \
                 WHEN $9 THEN now() + interval '35 seconds' ELSE planning_deadline END, \
             updated_at = now(), finished_at = CASE WHEN $2 = 'finished' THEN now() ELSE NULL END \
             WHERE match_id = $1 AND server_seq = $10",
        )
        .bind(match_id)
        .bind(status)
        .bind(seq_after_db)
        .bind(spectator_update.is_some())
        .bind(&state_hash)
        .bind(snapshot_json)
        .bind(spectator_json.unwrap_or(serde_json::Value::Null))
        .bind(replay_json)
        .bind(round_advanced)
        .bind(seq_before_db)
        .bind(finished)
        .bind(signed_result.as_ref().map(|result| result.0.clone()))
        .bind(signed_result.as_ref().map(|result| result.1.clone()))
        .bind(finished.then(|| self.result_key_id.as_str()))
        .bind(finished.then(|| self.result_public_key.as_slice().to_vec()))
        .bind(checkpoint_seq_db)
        .bind(
            stored_checkpoint
                .as_ref()
                .map(|checkpoint| checkpoint.bytes.clone()),
        )
        .bind(
            stored_checkpoint
                .as_ref()
                .map(|checkpoint| checkpoint.hash.clone()),
        )
        .bind(
            stored_checkpoint
                .as_ref()
                .map(|checkpoint| checkpoint.state_hash.clone()),
        )
        .execute(&mut *transaction)
        .await;
        let update_result = match update_result {
            Ok(result) => result,
            Err(_) => {
                let _ = transaction.rollback().await;
                *session = session_backup;
                return Err(PublicApiError::Unavailable);
            }
        };
        if update_result.rows_affected() != 1 {
            let _ = transaction.rollback().await;
            *session = session_backup;
            return Err(PublicApiError::Conflict);
        }
        sqlx::query(
            "INSERT INTO abu_match_commands \
             (match_id, server_seq, account_id, player_id, command_id, command, events, state_hash) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(match_id)
        .bind(seq_after_db)
        .bind(account_id)
        .bind(i16::from(player_id))
        .bind(command_id)
        .bind(command_json)
        .bind(events_json)
        .bind(&state_hash)
        .execute(&mut *transaction)
        .await
        .map_err(|_| {
            *session = session_backup.clone();
            PublicApiError::Unavailable
        })?;
        transaction.commit().await.map_err(|_| {
            *session = session_backup;
            PublicApiError::Unavailable
        })?;
        if let Some(checkpoint) = stored_checkpoint {
            runtime.set_checkpoint_seq(checkpoint.seq);
        }
        drop(session);

        for message in outcome.messages() {
            let _ = runtime.players.send(LiveUpdate {
                message: message.clone(),
                sender_account_id: Some(account_id),
            });
        }
        if let Some(delayed) = spectator_update {
            {
                let mut stored = runtime.delayed.write().await;
                stored.server_seq = delayed.server_seq;
                stored.snapshot = delayed.snapshot.clone();
                stored.available = true;
            }
            let _ = runtime.spectators.send(delayed);
        }
        Ok(Vec::new())
    }

    pub async fn expire_due_matches(&self) -> Result<usize, PublicServerStartupError> {
        let due = sqlx::query_scalar::<_, Uuid>(
            "SELECT match_id FROM abu_matches WHERE status = 'active' \
             AND planning_deadline <= now() ORDER BY planning_deadline LIMIT 32",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|_| PublicServerStartupError::DatabaseUnavailable)?;
        let mut commands_applied = 0;
        for match_id in due {
            let Some(runtime) = self.matches.read().await.get(&match_id).cloned() else {
                return Err(PublicServerStartupError::RecoveryUnavailable);
            };
            let (round, pending) = {
                let session = runtime.session.lock().await;
                let snapshot = session.snapshot();
                if snapshot.phase != Phase::Shop {
                    continue;
                }
                (
                    snapshot.round,
                    snapshot
                        .players
                        .iter()
                        .filter(|player| !player.shop_ready)
                        .map(|player| player.player_id)
                        .collect::<Vec<_>>(),
                )
            };
            for player_id in pending {
                let account_id = sqlx::query_scalar::<_, Uuid>(
                    "SELECT account_id FROM abu_match_participants \
                     WHERE match_id = $1 AND role = 'player' AND slot_id = $2",
                )
                .bind(match_id)
                .bind(i16::from(player_id))
                .fetch_optional(&self.pool)
                .await
                .map_err(|_| PublicServerStartupError::DatabaseUnavailable)?
                .ok_or(PublicServerStartupError::RecoveryUnavailable)?;
                let seq = {
                    let session = runtime.session.lock().await;
                    if session.snapshot().round != round || session.snapshot().phase != Phase::Shop
                    {
                        break;
                    }
                    session.server_seq()
                };
                self.apply_public_command(
                    match_id,
                    &runtime,
                    account_id,
                    player_id,
                    &format!("timeout-{round}-{player_id}"),
                    seq,
                    Command::EndShopPhase,
                )
                .await
                .map_err(|_| PublicServerStartupError::DatabaseUnavailable)?;
                commands_applied += 1;
            }
        }
        Ok(commands_applied)
    }

    pub async fn cleanup_public_ephemera(&self) -> Result<usize, PublicServerStartupError> {
        let expired_queue = sqlx::query(
            "DELETE FROM abu_matchmaking_queue \
             WHERE queued_at < now() - interval '15 minutes'",
        )
        .execute(&self.pool)
        .await
        .map_err(|_| PublicServerStartupError::DatabaseUnavailable)?
        .rows_affected() as usize;
        let expired_tickets = sqlx::query(
            "DELETE FROM abu_ws_tickets \
             WHERE expires_at < now() - interval '1 day' \
                OR consumed_at < now() - interval '1 day'",
        )
        .execute(&self.pool)
        .await
        .map_err(|_| PublicServerStartupError::DatabaseUnavailable)?
        .rows_affected() as usize;
        let expired_account_windows = sqlx::query(
            "DELETE FROM abu_api_rate_windows \
             WHERE window_started_at < now() - interval '1 day'",
        )
        .execute(&self.pool)
        .await
        .map_err(|_| PublicServerStartupError::DatabaseUnavailable)?
        .rows_affected() as usize;
        let expired_ip_windows = sqlx::query(
            "DELETE FROM abu_ip_rate_windows \
             WHERE window_started_at < now() - interval '1 day'",
        )
        .execute(&self.pool)
        .await
        .map_err(|_| PublicServerStartupError::DatabaseUnavailable)?
        .rows_affected() as usize;
        Ok(expired_queue + expired_tickets + expired_account_windows + expired_ip_windows)
    }
}

fn server_error(code: &str, message: &str, retryable: bool) -> ServerMessage {
    ServerMessage::Error {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
    }
}

#[derive(Debug, Clone, Copy)]
pub enum PublicApiError {
    Unauthorized,
    Forbidden,
    NotFound,
    Conflict,
    InvalidRequest,
    RateLimited,
    Unavailable,
    Internal,
}

#[derive(Serialize)]
struct PublicErrorBody {
    code: &'static str,
    message: &'static str,
    retryable: bool,
}

impl IntoResponse for PublicApiError {
    fn into_response(self) -> Response {
        let (status, body) = match self {
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                PublicErrorBody {
                    code: "unauthorized",
                    message: "authentication is required",
                    retryable: false,
                },
            ),
            Self::Forbidden => (
                StatusCode::FORBIDDEN,
                PublicErrorBody {
                    code: "forbidden",
                    message: "operation is not allowed",
                    retryable: false,
                },
            ),
            Self::NotFound => (
                StatusCode::NOT_FOUND,
                PublicErrorBody {
                    code: "not_found",
                    message: "resource was not found",
                    retryable: false,
                },
            ),
            Self::Conflict => (
                StatusCode::CONFLICT,
                PublicErrorBody {
                    code: "conflict",
                    message: "operation conflicts with current state",
                    retryable: true,
                },
            ),
            Self::InvalidRequest => (
                StatusCode::BAD_REQUEST,
                PublicErrorBody {
                    code: "invalid_request",
                    message: "request is invalid",
                    retryable: false,
                },
            ),
            Self::RateLimited => (
                StatusCode::TOO_MANY_REQUESTS,
                PublicErrorBody {
                    code: "rate_limited",
                    message: "request rate limit exceeded",
                    retryable: true,
                },
            ),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                PublicErrorBody {
                    code: "unavailable",
                    message: "service is temporarily unavailable",
                    retryable: true,
                },
            ),
            Self::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                PublicErrorBody {
                    code: "internal",
                    message: "request could not be completed",
                    retryable: true,
                },
            ),
        };
        (status, Json(body)).into_response()
    }
}

#[derive(Serialize)]
struct HealthBody {
    service: &'static str,
    status: &'static str,
    public_endpoints: bool,
}

#[derive(Clone)]
struct StagingState {
    missing_settings: Arc<Vec<&'static str>>,
}

#[derive(Serialize)]
struct ReadinessBody<'a> {
    status: &'static str,
    missing_settings: &'a [&'static str],
}

pub fn staging_router(missing_settings: Vec<&'static str>) -> Router {
    Router::new()
        .route("/health", get(staging_health))
        .route("/ready", get(staging_readiness))
        .with_state(StagingState {
            missing_settings: Arc::new(missing_settings),
        })
}

async fn staging_health() -> Json<HealthBody> {
    Json(HealthBody {
        service: "abu-public-server",
        status: "staging",
        public_endpoints: false,
    })
}

async fn staging_readiness(State(state): State<StagingState>) -> Response {
    let body = ReadinessBody {
        status: "staging",
        missing_settings: state.missing_settings.as_slice(),
    };
    (StatusCode::SERVICE_UNAVAILABLE, Json(body)).into_response()
}

pub fn public_router(state: PublicServerState) -> Router {
    let public_routes = api::router(state.clone());
    let health_routes = Router::new()
        .route("/health", get(ready_health))
        .route("/ready", get(ready_readiness))
        .with_state(state.clone());
    public_routes
        .merge(health_routes)
        .layer(axum::extract::DefaultBodyLimit::max(MAX_FRAME_BYTES))
        .layer(middleware::from_fn_with_state(state, require_secure_proxy))
}

async fn ready_health() -> Json<HealthBody> {
    Json(HealthBody {
        service: "abu-public-server",
        status: "ready",
        public_endpoints: true,
    })
}

async fn ready_readiness() -> Json<HealthBody> {
    ready_health().await
}

async fn require_secure_proxy(
    State(state): State<PublicServerState>,
    mut request: Request<Body>,
    next: Next,
) -> Response {
    let path = request.uri().path();
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    if origin
        .as_deref()
        .is_some_and(|origin| !state.config.allowed_origins.contains(origin))
    {
        return PublicApiError::Forbidden.into_response();
    }
    if path != "/health" && path != "/ready" {
        let forwarded_proto = request
            .headers()
            .get("x-forwarded-proto")
            .and_then(|value| value.to_str().ok());
        let proxy_token = request
            .headers()
            .get("x-abu-proxy-token")
            .map(HeaderValue::as_bytes);
        let valid_token = proxy_token.is_some_and(|candidate| {
            constant_time_eq(candidate, state.config.proxy_token.as_bytes())
        });
        if forwarded_proto != Some("https") || !valid_token {
            return PublicApiError::Forbidden.into_response();
        }
        let client_ip = request
            .headers()
            .get("x-abu-client-ip")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<IpAddr>().ok());
        let Some(client_ip) = client_ip else {
            return PublicApiError::Forbidden.into_response();
        };
        if let Err(error) = state.reserve_proxy_ip(client_ip).await {
            return error.into_response();
        }
        request.extensions_mut().insert(ProxyClientIp(client_ip));
    }

    if request.method() == Method::OPTIONS {
        let mut response = StatusCode::NO_CONTENT.into_response();
        add_public_cors(response.headers_mut(), origin.as_deref());
        return response;
    }

    let mut response = next.run(request).await;
    add_public_cors(response.headers_mut(), origin.as_deref());
    response
}

fn add_public_cors(headers: &mut HeaderMap, origin: Option<&str>) {
    let Some(origin) = origin else { return };
    let Ok(value) = HeaderValue::from_str(origin) else {
        return;
    };
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
    headers.append(header::VARY, HeaderValue::from_static("Origin"));
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("authorization, content-type"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("300"),
    );
}

#[derive(Clone, Copy)]
pub(super) struct ProxyClientIp(pub(super) IpAddr);

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0u8, |difference, (left, right)| difference | (left ^ right))
        == 0
}

pub(super) fn hex_bytes(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

#[derive(Clone)]
pub(super) struct LiveUpdate {
    pub(super) message: ServerMessage,
    pub(super) sender_account_id: Option<Uuid>,
}

#[derive(Clone)]
pub(super) struct DelayedUpdate {
    pub(super) server_seq: u64,
    pub(super) snapshot: MatchSnapshot,
}

#[derive(Clone)]
pub(super) struct DelayedSnapshot {
    pub(super) server_seq: u64,
    pub(super) snapshot: MatchSnapshot,
    pub(super) available: bool,
}

pub(super) struct PublicMatchRuntime {
    pub(super) session: AsyncMutex<PublicAuthoritativeMatch>,
    pub(super) players: broadcast::Sender<LiveUpdate>,
    pub(super) spectators: broadcast::Sender<DelayedUpdate>,
    pub(super) delayed: RwLock<DelayedSnapshot>,
    checkpoint_seq: AtomicU64,
}

#[derive(Serialize)]
struct SignedResultEnvelope<'a> {
    schema_version: u32,
    match_id: Uuid,
    engine_version: &'static str,
    api_version: &'static str,
    rules_version: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile_digest: Option<&'a str>,
    seed: u64,
    mod_hash: &'a str,
    content_hash: Option<&'a str>,
    final_state_hash: &'a str,
    replay: &'a serde_json::Value,
}

impl PublicMatchRuntime {
    pub(super) fn new(
        session: PublicAuthoritativeMatch,
        server_seq: u64,
        snapshot: MatchSnapshot,
        delayed_available: bool,
        checkpoint_seq: Option<u64>,
    ) -> Self {
        let (players, _) = broadcast::channel(128);
        let (spectators, _) = broadcast::channel(32);
        Self {
            session: AsyncMutex::new(session),
            players,
            spectators,
            delayed: RwLock::new(DelayedSnapshot {
                server_seq,
                snapshot,
                available: delayed_available,
            }),
            checkpoint_seq: AtomicU64::new(checkpoint_seq.unwrap_or(NO_CHECKPOINT_SEQ)),
        }
    }

    pub(super) fn checkpoint_seq(&self) -> Option<u64> {
        match self.checkpoint_seq.load(Ordering::Acquire) {
            NO_CHECKPOINT_SEQ => None,
            seq => Some(seq),
        }
    }

    pub(super) fn set_checkpoint_seq(&self, seq: u64) {
        self.checkpoint_seq.store(seq, Ordering::Release);
    }
}

fn public_rule_profile() -> &'static ValidatedRuleProfile {
    let profile = rule_profile(PUBLIC_PROFILE_ID)
        .expect("the public server profile is built into engine-core");
    assert_eq!(profile.canonical_digest(), PUBLIC_PROFILE_DIGEST);
    profile
}

fn stored_profile_metadata(profile: &ValidatedRuleProfile) -> String {
    format!(
        "{}{}{}",
        profile.profile().id,
        PROFILE_RULES_SEPARATOR,
        profile.canonical_digest()
    )
}

fn profile_for_stored_metadata(value: &str) -> Option<&'static ValidatedRuleProfile> {
    let (profile_id, digest) = value.split_once(PROFILE_RULES_SEPARATOR)?;
    let profile = rule_profile(profile_id)?;
    (digest == profile.canonical_digest()).then_some(profile)
}

fn validate_recovery_profile_metadata(
    rules_version: &str,
    replay: &Replay,
) -> Result<Option<&'static ValidatedRuleProfile>, ()> {
    if rules_version == LEGACY_PUBLIC_RULES_VERSION {
        if replay.schema_version != 2
            || replay.profile_id.is_some()
            || replay.profile_digest.is_some()
        {
            return Err(());
        }
        return Ok(None);
    }

    let profile = profile_for_stored_metadata(rules_version).ok_or(())?;
    if replay.schema_version != 3
        || replay.profile_id.as_deref() != Some(profile.profile().id.as_str())
        || replay.profile_digest.as_deref() != Some(profile.canonical_digest().as_str())
    {
        return Err(());
    }
    Ok(Some(profile))
}

/// Public matches use a profile-bound session for new rows while keeping an
/// explicit schema-2 session for active rows created by older server builds.
#[derive(Clone)]
pub(super) enum PublicAuthoritativeMatch {
    Legacy(crate::AuthoritativeMatch),
    Profiled(ProfiledPublicMatch),
}

#[derive(Clone)]
pub(super) struct ProfiledPublicMatch {
    match_id: String,
    participants: Vec<String>,
    match_state: Match,
    server_seq: u64,
    accepted: BTreeMap<(u8, String), PublicCommandOutcome>,
    accepted_command_ids: BTreeMap<(u8, String), u64>,
    replay: Replay,
}

#[derive(Clone)]
pub(super) struct PublicCommandOutcome {
    server_seq: u64,
    messages: Vec<ServerMessage>,
}

impl PublicCommandOutcome {
    pub(super) fn server_seq(&self) -> u64 {
        self.server_seq
    }
    pub(super) fn messages(&self) -> &[ServerMessage] {
        &self.messages
    }
}

impl PublicAuthoritativeMatch {
    pub(super) fn new_profiled_eight_player(
        match_id: impl Into<String>,
        plugin: ValidatedPlugin,
        seed: u64,
        participants: [String; EIGHT_PLAYER_SEATS],
    ) -> Result<Self, crate::SessionError> {
        let profile = public_rule_profile();
        let participants = participants.to_vec();
        if !valid_public_participants(&participants) {
            return Err(crate::SessionError::InvalidParticipants);
        }
        let mod_hash = crate::hex_mod_hash(plugin.mod_hash());
        let match_state = Match::new_eight_player_with_seats_and_rule_profile(
            plugin,
            seed,
            [SeatKind::Human; EIGHT_PLAYER_SEATS],
            profile,
        );
        let replay =
            Replay::new_with_metadata(seed, mod_hash, engine_version(), REPLAY_API_VERSION)
                .with_match_mode(ReplayMatchMode::EightPlayerPublic)
                .with_rule_profile(profile);
        Ok(Self::Profiled(ProfiledPublicMatch {
            match_id: match_id.into(),
            participants,
            match_state,
            server_seq: 0,
            accepted: BTreeMap::new(),
            accepted_command_ids: BTreeMap::new(),
            replay,
        }))
    }

    pub(super) fn new_legacy_eight_player(
        match_id: impl Into<String>,
        plugin: ValidatedPlugin,
        seed: u64,
        participants: [String; EIGHT_PLAYER_SEATS],
    ) -> Result<Self, crate::SessionError> {
        crate::AuthoritativeMatch::new_eight_player(match_id, plugin, seed, participants)
            .map(Self::Legacy)
    }

    pub(super) fn snapshot(&self) -> MatchSnapshot {
        match self {
            Self::Legacy(session) => session.snapshot(),
            Self::Profiled(session) => session.match_state.snapshot(),
        }
    }

    pub(super) fn replay(&self) -> Replay {
        match self {
            Self::Legacy(session) => session.replay(),
            Self::Profiled(session) => session
                .replay
                .clone()
                .with_final_state_hash(session.match_state.state_hash().to_string()),
        }
    }

    pub(super) fn server_seq(&self) -> u64 {
        match self {
            Self::Legacy(session) => session.server_seq(),
            Self::Profiled(session) => session.server_seq,
        }
    }

    pub(super) fn resync(&self, after_server_seq: u64) -> Option<ServerMessage> {
        match self {
            Self::Legacy(session) => session.resync(after_server_seq),
            Self::Profiled(session) => {
                (after_server_seq != session.server_seq).then(|| ServerMessage::ResyncSnapshot {
                    match_id: session.match_id.clone(),
                    server_seq: session.server_seq,
                    snapshot: session.match_state.snapshot(),
                })
            }
        }
    }

    pub(super) fn handle_command(
        &mut self,
        participant_id: &str,
        command_id: &str,
        expected_server_seq: u64,
        command: Command,
    ) -> Result<PublicCommandOutcome, crate::SessionError> {
        match self {
            Self::Legacy(session) => session
                .handle_command(participant_id, command_id, expected_server_seq, command)
                .map(|outcome| PublicCommandOutcome {
                    server_seq: outcome.server_seq(),
                    messages: outcome.messages().to_vec(),
                }),
            Self::Profiled(session) => {
                session.handle_command(participant_id, command_id, expected_server_seq, command)
            }
        }
    }

    pub(super) fn mod_hash(&self) -> &str {
        match self {
            Self::Legacy(session) => session.mod_hash(),
            Self::Profiled(session) => &session.replay.mod_hash,
        }
    }

    pub(super) fn profile_metadata(&self) -> Option<(&'static str, &'static str)> {
        matches!(self, Self::Profiled(_)).then_some((PUBLIC_PROFILE_ID, PUBLIC_PROFILE_DIGEST))
    }

    pub(super) fn rules_version(&self) -> String {
        match self {
            Self::Legacy(_) => LEGACY_PUBLIC_RULES_VERSION.to_owned(),
            Self::Profiled(_) => stored_profile_metadata(public_rule_profile()),
        }
    }

    pub(super) fn checkpoint_identity(&self) -> (String, Vec<String>) {
        match self {
            Self::Legacy(session) => {
                let (match_id, participants) = session.checkpoint_identity();
                (match_id.to_owned(), participants.to_vec())
            }
            Self::Profiled(session) => (session.match_id.clone(), session.participants.clone()),
        }
    }

    pub(super) fn checkpoint_command_ids(&self) -> Vec<(u8, String, u64)> {
        let mut commands = match self {
            Self::Legacy(session) => session.checkpoint_command_ids(),
            Self::Profiled(session) => session
                .accepted_command_ids
                .iter()
                .map(|((player_id, command_id), seq)| (*player_id, command_id.clone(), *seq))
                .collect(),
        };
        commands.sort_by_key(|(_, _, seq)| *seq);
        commands
    }

    pub(super) fn checkpoint_engine_state(&self) -> Result<Vec<u8>, ()> {
        let state = match self {
            Self::Legacy(session) => session.checkpoint_match_state(),
            Self::Profiled(session) => &session.match_state,
        };
        MatchCheckpoint::capture(state)
            .and_then(|checkpoint| checkpoint.to_bytes())
            .map_err(|_| ())
    }

    pub(super) fn from_checkpoint_state(
        match_id: String,
        participants: [String; EIGHT_PLAYER_SEATS],
        match_state: Match,
        server_seq: u64,
        replay: Replay,
        accepted_command_ids: Vec<(u8, String, u64)>,
        profiled: bool,
    ) -> Result<Self, crate::SessionError> {
        if !profiled {
            if match_state.rule_profile_metadata().is_some()
                || replay.profile_id.is_some()
                || replay.profile_digest.is_some()
            {
                return Err(crate::SessionError::InvalidParticipants);
            }
            return crate::AuthoritativeMatch::from_recovered_state(
                match_id,
                participants,
                match_state,
                server_seq,
                replay,
                accepted_command_ids,
            )
            .map(Self::Legacy);
        }
        let participants = participants.to_vec();
        let state_hash = match_state.state_hash().to_string();
        let replay_profile = match (
            replay.profile_id.as_deref(),
            replay.profile_digest.as_deref(),
        ) {
            (Some(profile_id), Some(profile_digest)) => Some((profile_id, profile_digest)),
            (None, None) => None,
            _ => return Err(crate::SessionError::InvalidParticipants),
        };
        if !valid_public_participants(&participants)
            || u64::try_from(replay.commands.len()).ok() != Some(server_seq)
            || replay.schema_version != 3
            || match_state.rule_profile_metadata() != replay_profile
            || replay.match_mode != ReplayMatchMode::EightPlayerPublic
            || replay.final_state_hash.as_deref() != Some(state_hash.as_str())
            || accepted_command_ids.len() != replay.commands.len()
        {
            return Err(crate::SessionError::InvalidParticipants);
        }
        let mut accepted_ids = BTreeMap::new();
        let mut accepted_sequences = BTreeSet::new();
        for (player_id, command_id, command_seq) in accepted_command_ids {
            if player_id as usize >= EIGHT_PLAYER_SEATS
                || command_seq == 0
                || command_seq > server_seq
                || command_id.is_empty()
                || command_id.len() > multiplayer_protocol::MAX_ID_BYTES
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
                return Err(crate::SessionError::InvalidParticipants);
            }
        }
        let mut replay = replay;
        replay.final_state_hash = None;
        Ok(Self::Profiled(ProfiledPublicMatch {
            match_id,
            participants,
            match_state,
            server_seq,
            accepted: BTreeMap::new(),
            accepted_command_ids: accepted_ids,
            replay,
        }))
    }
}

impl ProfiledPublicMatch {
    fn handle_command(
        &mut self,
        participant_id: &str,
        command_id: &str,
        expected_server_seq: u64,
        command: Command,
    ) -> Result<PublicCommandOutcome, crate::SessionError> {
        let player_id = self
            .participants
            .iter()
            .position(|participant| participant == participant_id)
            .map(|seat| seat as u8)
            .ok_or(crate::SessionError::UnknownParticipant)?;
        let cache_key = (player_id, command_id.to_owned());
        if let Some(outcome) = self.accepted.get(&cache_key) {
            return Ok(outcome.clone());
        }
        if let Some(server_seq) = self.accepted_command_ids.get(&cache_key) {
            return Err(crate::SessionError::CommandAlreadyAccepted {
                server_seq: *server_seq,
            });
        }
        if expected_server_seq != self.server_seq {
            return Err(crate::SessionError::SequenceMismatch {
                expected: self.server_seq,
                actual: expected_server_seq,
            });
        }
        if self.accepted.len() >= MAX_REPLAY_COMMANDS {
            return Err(crate::SessionError::CommandCacheFull);
        }
        let events = self
            .match_state
            .apply(player_id, command.clone())
            .map_err(crate::SessionError::Core)?;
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
        let outcome = PublicCommandOutcome {
            server_seq: self.server_seq,
            messages,
        };
        self.accepted.insert(cache_key, outcome.clone());
        Ok(outcome)
    }
}

fn valid_public_participants(participants: &[String]) -> bool {
    participants.len() == EIGHT_PLAYER_SEATS
        && participants.iter().all(|participant| {
            !participant.is_empty()
                && participant.len() <= multiplayer_protocol::MAX_ID_BYTES
                && !participant.chars().any(char::is_control)
        })
        && participants.iter().collect::<BTreeSet<_>>().len() == EIGHT_PLAYER_SEATS
}

#[cfg(test)]
mod reconnect_window_tests {
    use super::{
        can_accept_connection, recovery_reconnect_deadline_us, PLAYER_RECONNECT_WINDOW_SECONDS,
    };

    #[test]
    fn first_player_ticket_is_allowed_before_any_connection() {
        assert!(can_accept_connection("player", false, None, 1_000));
    }

    #[test]
    fn player_reconnect_is_allowed_before_but_not_at_or_after_deadline() {
        let disconnected_at_us = 5_000_000_i64;
        let deadline_us = disconnected_at_us + PLAYER_RECONNECT_WINDOW_SECONDS * 1_000_000;

        assert!(can_accept_connection(
            "player",
            false,
            Some(deadline_us),
            deadline_us - 1,
        ));
        assert!(!can_accept_connection(
            "player",
            false,
            Some(deadline_us),
            deadline_us,
        ));
        assert!(!can_accept_connection(
            "player",
            false,
            Some(deadline_us),
            deadline_us + 1,
        ));
    }

    #[test]
    fn connected_player_cannot_claim_another_ticket() {
        assert!(!can_accept_connection("player", true, None, 10_000));
    }

    #[test]
    fn spectator_reconnection_requires_a_live_lease() {
        let deadline_us = 5_000_000_i64;

        assert!(!can_accept_connection(
            "spectator",
            false,
            None,
            deadline_us - 1,
        ));
        assert!(can_accept_connection(
            "spectator",
            false,
            Some(deadline_us),
            deadline_us - 1,
        ));
        assert!(!can_accept_connection(
            "spectator",
            false,
            Some(deadline_us),
            deadline_us,
        ));
        assert!(!can_accept_connection(
            "spectator",
            false,
            Some(deadline_us),
            deadline_us + 1,
        ));
        assert!(!can_accept_connection(
            "spectator",
            true,
            Some(deadline_us),
            deadline_us - 1,
        ));
    }

    #[test]
    fn unknown_participant_roles_cannot_connect() {
        assert!(!can_accept_connection("admin", false, None, 10_000));
    }

    #[test]
    fn restart_uses_the_persisted_heartbeat_not_restart_time() {
        let last_seen_us = 1_000_000_i64;
        let restart_us = last_seen_us + 180_000_000;
        let deadline_us = recovery_reconnect_deadline_us(Some(last_seen_us), restart_us);

        assert_eq!(
            deadline_us,
            last_seen_us + PLAYER_RECONNECT_WINDOW_SECONDS * 1_000_000,
        );
        assert!(deadline_us < restart_us);
        assert!(!can_accept_connection(
            "player",
            false,
            Some(deadline_us),
            restart_us,
        ));
    }

    #[test]
    fn restart_keeps_only_the_remaining_part_of_the_window() {
        let last_seen_us = 10_000_000_i64;
        let restart_us = last_seen_us + 119_000_000;
        let deadline_us = recovery_reconnect_deadline_us(Some(last_seen_us), restart_us);

        assert_eq!(deadline_us - restart_us, 1_000_000);
        assert!(can_accept_connection(
            "player",
            false,
            Some(deadline_us),
            restart_us,
        ));
    }

    #[test]
    fn restart_reconnect_window_expires_at_the_persisted_heartbeat_boundary() {
        let last_seen_us = 50_000_000_i64;
        let deadline_us = last_seen_us + PLAYER_RECONNECT_WINDOW_SECONDS * 1_000_000;
        let before_deadline_us = deadline_us - 1;

        assert_eq!(
            recovery_reconnect_deadline_us(Some(last_seen_us), before_deadline_us),
            deadline_us,
        );
        assert!(can_accept_connection(
            "player",
            false,
            Some(deadline_us),
            before_deadline_us,
        ));
        for restart_us in [deadline_us, deadline_us + 1] {
            let recovered_deadline_us =
                recovery_reconnect_deadline_us(Some(last_seen_us), restart_us);
            assert!(!can_accept_connection(
                "player",
                false,
                Some(recovered_deadline_us),
                restart_us,
            ));
        }
    }

    #[test]
    fn restart_fails_closed_when_heartbeat_is_missing_or_in_the_future() {
        let now_us = 20_000_000_i64;
        for last_seen in [None, Some(now_us + 1)] {
            let deadline_us = recovery_reconnect_deadline_us(last_seen, now_us);
            assert!(!can_accept_connection(
                "player",
                false,
                Some(deadline_us),
                now_us,
            ));
        }
    }
}

#[cfg(test)]
mod public_rule_profile_compat_tests {
    use super::{
        public_rule_profile, stored_profile_metadata, validate_recovery_profile_metadata,
        EIGHT_PLAYER_SEATS, LEGACY_PUBLIC_RULES_VERSION, PUBLIC_PROFILE_DIGEST, PUBLIC_PROFILE_ID,
    };
    use engine_core::replay::{Replay, ReplayMatchMode, REPLAY_API_VERSION};
    use engine_core::{PluginData, ValidatedPlugin};

    fn reference_plugin() -> ValidatedPlugin {
        let manifest = include_str!("../../../mods/reference-mod/manifest.json");
        let source_units = [
            include_str!("../../../mods/reference-mod/units/ember_scout.json"),
            include_str!("../../../mods/reference-mod/units/stone_warden.json"),
            include_str!("../../../mods/reference-mod/units/mist_healer.json"),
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

    fn schema_two_replay() -> Replay {
        Replay::new_with_metadata(
            7,
            "a".repeat(64),
            engine_core::engine_version(),
            REPLAY_API_VERSION,
        )
        .with_match_mode(ReplayMatchMode::EightPlayerPublic)
        .with_final_state_hash("123")
    }

    #[test]
    fn legacy_schema_two_active_rows_keep_the_explicit_compatibility_path() {
        let replay = schema_two_replay();
        assert!(
            validate_recovery_profile_metadata(LEGACY_PUBLIC_RULES_VERSION, &replay)
                .expect("legacy metadata is recoverable")
                .is_none()
        );
        assert_eq!(replay.schema_version, 2);
        let encoded = serde_json::to_vec(&replay).expect("schema-2 replay serializes");
        let imported =
            Replay::from_json(std::str::from_utf8(&encoded).expect("serialized replay is UTF-8"))
                .expect("schema-2 replay imports");
        assert_eq!(
            serde_json::to_vec(&imported).expect("recovered replay serializes"),
            encoded
        );
    }

    #[test]
    fn recovery_requires_profile_id_and_digest_to_match_schema_three_replay() {
        let profile = public_rule_profile();
        assert_eq!(profile.profile().id, PUBLIC_PROFILE_ID);
        assert_eq!(profile.canonical_digest(), PUBLIC_PROFILE_DIGEST);
        let rules_version = stored_profile_metadata(profile);
        let replay = schema_two_replay().with_rule_profile(profile);
        assert_eq!(replay.schema_version, 3);
        assert_eq!(
            validate_recovery_profile_metadata(&rules_version, &replay)
                .expect("profile metadata recovers")
                .expect("profile is present")
                .profile()
                .id,
            PUBLIC_PROFILE_ID,
        );

        let mut tampered = replay.clone();
        tampered.profile_digest = Some("0".repeat(64));
        assert!(validate_recovery_profile_metadata(&rules_version, &tampered).is_err());
        assert!(validate_recovery_profile_metadata(
            &format!("{PUBLIC_PROFILE_ID}:{}", "0".repeat(64)),
            &replay,
        )
        .is_err());
    }

    #[test]
    fn new_public_session_binds_schema_three_profile_into_the_initial_state_hash() {
        let participants: [String; EIGHT_PLAYER_SEATS] =
            std::array::from_fn(|seat| format!("player-{seat}"));
        let plugin = reference_plugin();
        let profiled = super::PublicAuthoritativeMatch::new_profiled_eight_player(
            "new-match",
            plugin.clone(),
            7,
            participants.clone(),
        )
        .expect("profiled match constructs");
        let legacy = super::PublicAuthoritativeMatch::new_legacy_eight_player(
            "old-match",
            plugin,
            7,
            participants,
        )
        .expect("legacy match constructs");
        assert_eq!(profiled.replay().schema_version, 3);
        assert_eq!(
            profiled.replay().profile_id.as_deref(),
            Some(PUBLIC_PROFILE_ID)
        );
        assert_eq!(
            profiled.replay().profile_digest.as_deref(),
            Some(PUBLIC_PROFILE_DIGEST)
        );
        assert_eq!(legacy.replay().schema_version, 2);
        assert_ne!(profiled.snapshot().state_hash, legacy.snapshot().state_hash);
    }
}

#[cfg(test)]
mod recovery_telemetry_tests {
    use super::{recovery_telemetry_event, RecoveryPhase};
    use std::time::Duration;

    #[test]
    fn recovery_failure_event_contains_only_static_phase_and_aggregate_metrics() {
        let event = recovery_telemetry_event(
            "failed",
            RecoveryPhase::TailReplay,
            Duration::from_millis(42),
            3,
            1,
            7,
        );

        assert_eq!(
            event,
            serde_json::json!({
                "event": "abu_match_recovery",
                "outcome": "failed",
                "phase": "tail_replay",
                "duration_ms": 42,
                "active_matches": 3,
                "restored_matches": 1,
                "tail_commands_replayed": 7,
            }),
        );
        let serialized = event.to_string();
        for sensitive_name in [
            "match_id",
            "account_id",
            "token",
            "snapshot",
            "replay_payload",
        ] {
            assert!(!serialized.contains(sensitive_name));
        }
    }

    #[test]
    fn recovery_phases_have_stable_low_cardinality_labels() {
        assert_eq!(RecoveryPhase::TailReplay.label(), "tail_replay");
        assert_eq!(RecoveryPhase::StartupTimeout.label(), "startup_timeout");
    }
}

#[cfg(test)]
mod postgres_recovery_tests {
    use super::*;
    use engine_core::{PluginData, ValidatedPlugin};
    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
    use std::process::{Command as ProcessCommand, Output as ProcessOutput, Stdio};
    use std::str::FromStr;
    use tokio::sync::broadcast::error::TryRecvError;

    struct TestDatabase {
        database_url: String,
        schema: String,
        admin_pool: PgPool,
        pool: PgPool,
    }

    impl TestDatabase {
        async fn new() -> Self {
            let database_url = test_database_url();

            let admin_pool = PgPoolOptions::new()
                .max_connections(2)
                .connect(&database_url)
                .await
                .unwrap_or_else(|_| panic!("could not connect to ABU_TEST_DATABASE_URL"));
            let schema = format!("abu_recovery_test_{}", Uuid::new_v4().simple());
            let options = PgConnectOptions::from_str(&database_url)
                .unwrap_or_else(|_| panic!("ABU_TEST_DATABASE_URL is not a valid PostgreSQL URL"))
                .options([("search_path", schema.as_str())]);
            sqlx::query(&format!("CREATE SCHEMA {schema}"))
                .execute(&admin_pool)
                .await
                .unwrap_or_else(|_| panic!("could not create isolated PostgreSQL test schema"));

            let pool_result: Result<PgPool, &'static str> = async {
                let pool = match PgPoolOptions::new()
                    .max_connections(4)
                    .connect_with(options)
                    .await
                {
                    Ok(pool) => pool,
                    Err(_) => return Err("could not connect to isolated PostgreSQL test schema"),
                };
                let current_schema: String = match sqlx::query_scalar("SELECT current_schema()")
                    .fetch_one(&pool)
                    .await
                {
                    Ok(current_schema) => current_schema,
                    Err(_) => {
                        pool.close().await;
                        return Err("could not verify isolated PostgreSQL test schema");
                    }
                };
                if current_schema != schema {
                    pool.close().await;
                    return Err("isolated PostgreSQL search_path selected another schema");
                }
                if MIGRATOR.run(&pool).await.is_err() {
                    pool.close().await;
                    return Err("could not migrate isolated PostgreSQL test schema");
                }
                Ok(pool)
            }
            .await;
            let pool = match pool_result {
                Ok(pool) => pool,
                Err(setup_error) => {
                    let cleanup_result = sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
                        .execute(&admin_pool)
                        .await;
                    admin_pool.close().await;
                    if cleanup_result.is_err() {
                        panic!("{setup_error}; partially initialized schema cleanup failed");
                    }
                    panic!("{setup_error}");
                }
            };

            Self {
                database_url,
                schema,
                admin_pool,
                pool,
            }
        }

        async fn finish(self) {
            self.finish_result()
                .await
                .expect("isolated PostgreSQL test schema drops cleanly");
        }

        async fn finish_result(self) -> Result<(), sqlx::Error> {
            self.pool.close().await;
            let drop_result = sqlx::query(&format!("DROP SCHEMA {} CASCADE", self.schema))
                .execute(&self.admin_pool)
                .await
                .map(|_| ());
            self.admin_pool.close().await;
            drop_result
        }
    }

    fn test_database_url() -> String {
        let database_url = std::env::var("ABU_TEST_DATABASE_URL").unwrap_or_else(|_| {
            panic!("set ABU_TEST_DATABASE_URL to a disposable loopback PostgreSQL database")
        });
        let parsed_url = reqwest::Url::parse(&database_url)
            .unwrap_or_else(|_| panic!("ABU_TEST_DATABASE_URL is not a valid URL"));
        assert!(
            is_loopback_database_url(&parsed_url),
            "PostgreSQL tests only accept a loopback ABU_TEST_DATABASE_URL"
        );
        database_url
    }

    fn is_loopback_database_url(database_url: &reqwest::Url) -> bool {
        let Some(host) = database_url.host_str() else {
            return false;
        };
        let host = host
            .strip_prefix('[')
            .and_then(|host| host.strip_suffix(']'))
            .unwrap_or(host);
        host.eq_ignore_ascii_case("localhost")
            || host
                .parse::<std::net::IpAddr>()
                .map(|address| address.is_loopback())
                .unwrap_or(false)
    }

    #[test]
    fn postgres_test_url_validation_accepts_loopback_and_rejects_remote_hosts() {
        for (value, expected) in [
            ("postgres://127.0.0.1/test", true),
            ("postgres://localhost/test", true),
            ("postgres://[::1]/test", true),
            ("postgres://example.com/test", false),
        ] {
            let database_url = reqwest::Url::parse(value).expect("test database URL parses");
            assert_eq!(
                is_loopback_database_url(&database_url),
                expected,
                "unexpected loopback classification for {value}",
            );
        }
    }

    fn reference_plugin() -> ValidatedPlugin {
        let manifest = include_str!("../../../mods/reference-mod/manifest.json");
        let source_units = [
            include_str!("../../../mods/reference-mod/units/ember_scout.json"),
            include_str!("../../../mods/reference-mod/units/stone_warden.json"),
            include_str!("../../../mods/reference-mod/units/mist_healer.json"),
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

    fn test_state(pool: PgPool, plugin: ValidatedPlugin) -> PublicServerState {
        let config = PublicServerConfig {
            bind_addr: "127.0.0.1:0".parse().expect("loopback test address parses"),
            issuer: "https://issuer.invalid".to_owned(),
            audience: "test-audience".to_owned(),
            client_id: "test-client".to_owned(),
            database_url: "postgres://unused.invalid/test".to_owned(),
            allowed_origins: BTreeSet::new(),
            proxy_token: "test-only-proxy-token".to_owned(),
            result_signing_seed: [7; 32],
        };
        let result_signing_key = Arc::new(ed25519_dalek::SigningKey::from_bytes(
            &config.result_signing_seed,
        ));
        let result_public_key = *result_signing_key.verifying_key().as_bytes();
        let key_digest = sha2::Sha256::digest(result_public_key);
        let result_key_id = format!("abu-ed25519-{}", hex_bytes(&key_digest[..8]));

        PublicServerState {
            config: Arc::new(config),
            pool,
            validator: crate::auth::OidcValidator::inert_for_tests(),
            plugin,
            matches: Arc::new(RwLock::new(BTreeMap::new())),
            result_signing_key,
            result_key_id: Arc::new(result_key_id),
            result_public_key: Arc::new(result_public_key),
        }
    }

    async fn seed_active_match(
        pool: &PgPool,
        plugin: &ValidatedPlugin,
    ) -> (Uuid, [Uuid; EIGHT_PLAYER_SEATS], PublicMatchRuntime) {
        let match_id = Uuid::new_v4();
        let seed = 73_u64;
        let accounts: [Uuid; EIGHT_PLAYER_SEATS] = std::array::from_fn(|_| Uuid::new_v4());
        let participants: [String; EIGHT_PLAYER_SEATS] =
            accounts.map(|account_id| account_id.to_string());
        let session = PublicAuthoritativeMatch::new_profiled_eight_player(
            match_id.to_string(),
            plugin.clone(),
            seed,
            participants,
        )
        .expect("profiled eight-player match constructs");
        let snapshot = session.snapshot();
        let spectator_snapshot = PublicMatchSnapshot::for_spectator(&snapshot, 0)
            .expect("initial spectator projection is safe")
            .snapshot()
            .clone();
        let replay = serde_json::to_value(session.replay()).expect("initial replay serializes");
        sqlx::query(
            "INSERT INTO abu_matches \
             (match_id, status, seed, mod_hash, engine_version, api_version, rules_version, \
              server_seq, spectator_server_seq, state_hash, snapshot, spectator_snapshot, replay) \
             VALUES ($1, 'active', $2, $3, $4, $5, $6, 0, 0, $7, $8, $9, $10)",
        )
        .bind(match_id)
        .bind(seed.to_le_bytes().to_vec())
        .bind(crate::hex_mod_hash(plugin.mod_hash()))
        .bind(engine_version())
        .bind(REPLAY_API_VERSION)
        .bind(stored_profile_metadata(public_rule_profile()))
        .bind(snapshot.state_hash.to_string())
        .bind(serde_json::to_value(&snapshot).expect("initial snapshot serializes"))
        .bind(
            serde_json::to_value(&spectator_snapshot)
                .expect("initial spectator snapshot serializes"),
        )
        .bind(replay)
        .execute(pool)
        .await
        .expect("active test match persists");

        for (slot, account_id) in accounts.iter().enumerate() {
            sqlx::query(
                "INSERT INTO abu_accounts (account_id, issuer, subject) VALUES ($1, $2, $3)",
            )
            .bind(account_id)
            .bind("https://issuer.invalid")
            .bind(format!("test-account-{account_id}"))
            .execute(pool)
            .await
            .expect("test account persists");
            sqlx::query(
                "INSERT INTO abu_match_participants (match_id, account_id, role, slot_id) \
                 VALUES ($1, $2, 'player', $3)",
            )
            .bind(match_id)
            .bind(account_id)
            .bind(i16::try_from(slot).expect("seat fits in SMALLINT"))
            .execute(pool)
            .await
            .expect("test participant persists");
        }

        (
            match_id,
            accounts,
            PublicMatchRuntime::new(session, 0, spectator_snapshot, false, None),
        )
    }

    async fn insert_spectator_account(pool: &PgPool) -> Uuid {
        let account_id = Uuid::new_v4();
        sqlx::query("INSERT INTO abu_accounts (account_id, issuer, subject) VALUES ($1, $2, $3)")
            .bind(account_id)
            .bind("https://issuer.invalid")
            .bind(format!("spectator-{account_id}"))
            .execute(pool)
            .await
            .expect("spectator account persists");
        account_id
    }

    async fn issue_spectator_ticket(
        state: &PublicServerState,
        match_id: Uuid,
        account_id: Uuid,
        client_ip: IpAddr,
    ) -> Result<(i16, String), PublicApiError> {
        super::api::issue_spectator_ticket_for_test(state, match_id, account_id, client_ip).await
    }

    async fn spectator_deadline_us(pool: &PgPool, match_id: Uuid, account_id: Uuid) -> Option<i64> {
        sqlx::query_scalar(
            "SELECT CASE WHEN reconnect_deadline IS NULL THEN NULL \
             ELSE floor(EXTRACT(EPOCH FROM reconnect_deadline) * 1000000)::BIGINT END \
             FROM abu_match_participants WHERE match_id = $1 AND account_id = $2 \
               AND role = 'spectator'",
        )
        .bind(match_id)
        .bind(account_id)
        .fetch_one(pool)
        .await
        .expect("spectator reconnect deadline reads")
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_spectator_migration_backfills_only_active_matches() {
        let database = TestDatabase::new().await;
        sqlx::query(
            "ALTER TABLE abu_match_participants \
             ADD CONSTRAINT abu_match_spectator_has_no_reconnect_deadline \
             CHECK (role = 'player' OR reconnect_deadline IS NULL)",
        )
        .execute(&database.pool)
        .await
        .expect("legacy spectator constraint is restored for migration coverage");

        let plugin = reference_plugin();
        let (active_match_id, _, active_runtime) = seed_active_match(&database.pool, &plugin).await;
        drop(active_runtime);
        let (finished_match_id, _, finished_runtime) =
            seed_active_match(&database.pool, &plugin).await;
        drop(finished_runtime);
        sqlx::query("UPDATE abu_matches SET status = 'finished' WHERE match_id = $1")
            .bind(finished_match_id)
            .execute(&database.pool)
            .await
            .expect("historical match is marked finished");

        let active_account = insert_spectator_account(&database.pool).await;
        let finished_account = insert_spectator_account(&database.pool).await;
        for (match_id, account_id) in [
            (active_match_id, active_account),
            (finished_match_id, finished_account),
        ] {
            sqlx::query(
                "INSERT INTO abu_match_participants (match_id, account_id, role, slot_id) \
                 VALUES ($1, $2, 'spectator', 0)",
            )
            .bind(match_id)
            .bind(account_id)
            .execute(&database.pool)
            .await
            .expect("legacy disconnected spectator persists without a deadline");
        }

        sqlx::raw_sql(include_str!(
            "../migrations/0005_spectator_reconnect_lease.sql"
        ))
        .execute(&database.pool)
        .await
        .expect("spectator lease migration applies to the legacy schema");
        let active_deadline =
            spectator_deadline_us(&database.pool, active_match_id, active_account).await;
        let finished_deadline =
            spectator_deadline_us(&database.pool, finished_match_id, finished_account).await;
        let now_us: i64 = sqlx::query_scalar(
            "SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::BIGINT",
        )
        .fetch_one(&database.pool)
        .await
        .expect("database clock is available");
        let active_deadline = active_deadline.expect("active spectator receives a lease");
        assert!(active_deadline > now_us);
        assert!(active_deadline - now_us <= 120_000_000);
        assert_eq!(
            finished_deadline, None,
            "finished-match participant history is not rewritten",
        );

        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_spectator_missing_lease_is_recycled_on_ticket_request() {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin.clone());
        let (match_id, _, runtime) = seed_active_match(&database.pool, &plugin).await;
        drop(runtime);
        let account_id = insert_spectator_account(&database.pool).await;
        sqlx::query(
            "INSERT INTO abu_match_participants (match_id, account_id, role, slot_id) \
             VALUES ($1, $2, 'spectator', 0)",
        )
        .bind(match_id)
        .bind(account_id)
        .execute(&database.pool)
        .await
        .expect("legacy spectator row has no lease");

        let client_ip = "127.0.0.1".parse().expect("loopback address parses");
        let (slot_id, ticket) = issue_spectator_ticket(&state, match_id, account_id, client_ip)
            .await
            .expect("missing lease is removed and the same account can reserve a seat");
        assert_eq!(slot_id, 0);
        let deadline = spectator_deadline_us(&database.pool, match_id, account_id)
            .await
            .expect("replacement reservation has a deadline");
        let now_us: i64 = sqlx::query_scalar(
            "SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::BIGINT",
        )
        .fetch_one(&database.pool)
        .await
        .expect("database clock is available");
        assert!(deadline > now_us);
        assert!(deadline - now_us <= 120_000_000);
        super::ws::consume_ticket_for_test(&database.pool, match_id, &ticket, Uuid::new_v4())
            .await
            .expect("replacement ticket claims its new live lease");

        drop(state);
        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_spectator_restart_removes_missing_disconnected_lease() {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin.clone());
        let (match_id, _, runtime) = seed_active_match(&database.pool, &plugin).await;
        drop(runtime);
        let account_id = insert_spectator_account(&database.pool).await;
        sqlx::query(
            "INSERT INTO abu_match_participants (match_id, account_id, role, slot_id) \
             VALUES ($1, $2, 'spectator', 0)",
        )
        .bind(match_id)
        .bind(account_id)
        .execute(&database.pool)
        .await
        .expect("legacy disconnected spectator has no lease");

        let mut telemetry = RecoveryTelemetry::default();
        state
            .recover_active_matches_inner(&mut telemetry)
            .await
            .expect("startup recovery handles a missing spectator lease");
        assert_eq!(telemetry.restored_matches, 1);
        let participant_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM abu_match_participants \
             WHERE match_id = $1 AND account_id = $2 AND role = 'spectator'",
        )
        .bind(match_id)
        .bind(account_id)
        .fetch_one(&database.pool)
        .await
        .expect("stale spectator reservation count reads");
        assert_eq!(participant_count, 0, "a missing lease cannot wedge a seat");

        drop(state);
        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_spectator_ticket_reserves_and_renews_lease() {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin.clone());
        let (match_id, _, runtime) = seed_active_match(&database.pool, &plugin).await;
        drop(runtime);
        let account_id = insert_spectator_account(&database.pool).await;
        let client_ip = "127.0.0.1".parse().expect("loopback test address parses");

        let (first_slot, first_ticket) =
            issue_spectator_ticket(&state, match_id, account_id, client_ip)
                .await
                .expect("first spectator ticket reserves a seat");
        let initial_deadline = spectator_deadline_us(&database.pool, match_id, account_id).await;
        let initial_deadline = initial_deadline.expect("first ticket persists its lease");
        let now_us: i64 = sqlx::query_scalar(
            "SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::BIGINT",
        )
        .fetch_one(&database.pool)
        .await
        .expect("database clock reads");
        assert!(initial_deadline > now_us);
        assert!(initial_deadline - now_us <= 120_000_000);

        let connection_id = Uuid::new_v4();
        super::ws::consume_ticket_for_test(&database.pool, match_id, &first_ticket, connection_id)
            .await
            .expect("reserved spectator ticket connects");
        assert_eq!(
            spectator_deadline_us(&database.pool, match_id, account_id).await,
            None,
            "connected spectators do not need a reconnect deadline",
        );

        super::ws::mark_disconnected_for_test(&state, match_id, account_id, connection_id).await;
        let disconnected_deadline = spectator_deadline_us(&database.pool, match_id, account_id)
            .await
            .expect("disconnect starts a spectator lease");
        let (reconnected_slot, reconnect_ticket) =
            issue_spectator_ticket(&state, match_id, account_id, client_ip)
                .await
                .expect("account reconnects during its lease");
        let renewed_deadline = spectator_deadline_us(&database.pool, match_id, account_id)
            .await
            .expect("reconnect ticket renews the lease");
        assert_eq!(reconnected_slot, first_slot);
        assert!(renewed_deadline > disconnected_deadline);

        super::ws::consume_ticket_for_test(
            &database.pool,
            match_id,
            &reconnect_ticket,
            Uuid::new_v4(),
        )
        .await
        .expect("renewed spectator ticket connects");
        assert_eq!(
            spectator_deadline_us(&database.pool, match_id, account_id).await,
            None,
        );

        drop(state);
        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_expired_spectator_lease_recycles_slot_and_cascades_old_ticket() {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin.clone());
        let (match_id, _, runtime) = seed_active_match(&database.pool, &plugin).await;
        drop(runtime);
        let first_account = insert_spectator_account(&database.pool).await;
        let second_account = insert_spectator_account(&database.pool).await;
        let waiting_account = insert_spectator_account(&database.pool).await;
        let client_ip = "127.0.0.1".parse().expect("loopback test address parses");
        let (first_slot, old_ticket) =
            issue_spectator_ticket(&state, match_id, first_account, client_ip)
                .await
                .expect("first account receives a spectator seat");
        issue_spectator_ticket(&state, match_id, second_account, client_ip)
            .await
            .expect("second account receives a spectator seat");
        assert!(matches!(
            issue_spectator_ticket(&state, match_id, waiting_account, client_ip).await,
            Err(PublicApiError::Conflict),
        ));

        let expired = sqlx::query(
            "UPDATE abu_match_participants SET reconnect_deadline = clock_timestamp() - interval '1 microsecond' \
             WHERE match_id = $1 AND account_id = $2 AND role = 'spectator' AND connected = FALSE",
        )
        .bind(match_id)
        .bind(first_account)
        .execute(&database.pool)
        .await
        .expect("first spectator lease expires");
        assert_eq!(expired.rows_affected(), 1);

        let (recycled_slot, _) =
            issue_spectator_ticket(&state, match_id, waiting_account, client_ip)
                .await
                .expect("waiting account receives the expired seat");
        assert_eq!(recycled_slot, first_slot);
        let old_ticket_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM abu_ws_tickets WHERE match_id = $1 AND account_id = $2",
        )
        .bind(match_id)
        .bind(first_account)
        .fetch_one(&database.pool)
        .await
        .expect("old spectator ticket count reads");
        assert_eq!(
            old_ticket_count, 0,
            "participant deletion cascades old tickets"
        );
        assert!(super::ws::consume_ticket_for_test(
            &database.pool,
            match_id,
            &old_ticket,
            Uuid::new_v4(),
        )
        .await
        .is_err());
        let spectator_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM abu_match_participants WHERE match_id = $1 AND role = 'spectator'",
        )
        .bind(match_id)
        .fetch_one(&database.pool)
        .await
        .expect("spectator seat count reads");
        assert_eq!(spectator_count, 2);

        drop(state);
        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_spectator_concurrent_allocations_never_exceed_two_slots() {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin.clone());
        let (match_id, _, runtime) = seed_active_match(&database.pool, &plugin).await;
        drop(runtime);
        let accounts = [
            insert_spectator_account(&database.pool).await,
            insert_spectator_account(&database.pool).await,
            insert_spectator_account(&database.pool).await,
        ];
        let addresses = ["127.0.0.1", "127.0.0.2", "127.0.0.3"]
            .map(|address| address.parse().expect("loopback address parses"));
        let (first, second, third) = tokio::join!(
            issue_spectator_ticket(&state, match_id, accounts[0], addresses[0]),
            issue_spectator_ticket(&state, match_id, accounts[1], addresses[1]),
            issue_spectator_ticket(&state, match_id, accounts[2], addresses[2]),
        );
        let successful_requests = [first.is_ok(), second.is_ok(), third.is_ok()]
            .into_iter()
            .filter(|succeeded| *succeeded)
            .count();
        assert_eq!(successful_requests, 2);
        let spectator_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM abu_match_participants WHERE match_id = $1 AND role = 'spectator'",
        )
        .bind(match_id)
        .fetch_one(&database.pool)
        .await
        .expect("spectator seat count reads");
        assert_eq!(spectator_count, 2);

        drop(state);
        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_spectator_restart_refreshes_connected_lease_and_preserves_disconnected_lease()
    {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin);
        let (match_id, _, runtime) = seed_active_match(&database.pool, &state.plugin).await;
        drop(runtime);
        let connected_account = insert_spectator_account(&database.pool).await;
        let disconnected_account = insert_spectator_account(&database.pool).await;
        let connection_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO abu_match_participants (match_id, account_id, role, slot_id, connected, connection_id) \
             VALUES ($1, $2, 'spectator', 0, TRUE, $3)",
        )
        .bind(match_id)
        .bind(connected_account)
        .bind(connection_id)
        .execute(&database.pool)
        .await
        .expect("connected spectator state persists before restart");
        sqlx::query(
            "INSERT INTO abu_match_participants (match_id, account_id, role, slot_id, reconnect_deadline) \
             VALUES ($1, $2, 'spectator', 1, clock_timestamp() + interval '80 seconds')",
        )
        .bind(match_id)
        .bind(disconnected_account)
        .execute(&database.pool)
        .await
        .expect("disconnected spectator lease persists before restart");
        let disconnected_deadline =
            spectator_deadline_us(&database.pool, match_id, disconnected_account)
                .await
                .expect("disconnected deadline exists before restart");

        let mut telemetry = RecoveryTelemetry::default();
        state
            .recover_active_matches_inner(&mut telemetry)
            .await
            .expect("server recovers active match after restart");
        assert_eq!(telemetry.restored_matches, 1);
        let connected_row = sqlx::query(
            "SELECT connected, connection_id IS NULL AS connection_cleared, \
             floor(EXTRACT(EPOCH FROM reconnect_deadline - clock_timestamp()) * 1000000)::BIGINT \
                 AS remaining_us \
             FROM abu_match_participants WHERE match_id = $1 AND account_id = $2 AND role = 'spectator'",
        )
        .bind(match_id)
        .bind(connected_account)
        .fetch_one(&database.pool)
        .await
        .expect("connected spectator recovery state reads");
        assert!(!connected_row.try_get::<bool, _>("connected").unwrap());
        assert!(connected_row
            .try_get::<bool, _>("connection_cleared")
            .unwrap());
        let remaining_us: i64 = connected_row.try_get("remaining_us").unwrap();
        assert!(remaining_us > 119_000_000);
        assert!(remaining_us <= 120_000_000);
        assert_eq!(
            spectator_deadline_us(&database.pool, match_id, disconnected_account).await,
            Some(disconnected_deadline),
        );

        drop(state);
        database.finish().await;
    }

    async fn apply_commands(
        state: &PublicServerState,
        match_id: Uuid,
        accounts: &[Uuid; EIGHT_PLAYER_SEATS],
        runtime: &PublicMatchRuntime,
        count: usize,
    ) {
        for index in 0..count {
            let (player_id, command) = if index == 0 {
                (0, Command::EndShopPhase)
            } else if index % 2 == 1 {
                (1, Command::LockShop)
            } else {
                (1, Command::UnlockShop)
            };
            let result = state
                .apply_public_command(
                    match_id,
                    runtime,
                    accounts[usize::from(player_id)],
                    player_id,
                    &format!("command-{}", index + 1),
                    index as u64,
                    command,
                )
                .await;
            assert!(result.is_ok(), "command {} persists", index + 1);
            assert!(result.expect("command result is successful").is_empty());
        }
    }

    const PROCESS_RESTART_MODE_ENV: &str = "ABU_TEST_PROCESS_RESTART_MODE";
    const PROCESS_RESTART_SCHEMA_ENV: &str = "ABU_TEST_PROCESS_RESTART_SCHEMA";
    const PROCESS_RESTART_MATCH_ID_ENV: &str = "ABU_TEST_PROCESS_RESTART_MATCH_ID";
    const PROCESS_RESTART_CHILD_TEST: &str =
        "public_server::postgres_recovery_tests::postgres_process_restart_child";
    const PROCESS_RESTART_COMPLETION_PREFIX: &str = "ABU_TEST_PROCESS_RESTART_COMPLETED";
    const PROCESS_RESTART_CHILD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

    struct ProcessExecution {
        output: ProcessOutput,
        timed_out: bool,
        termination_error: Option<String>,
    }

    fn run_process_restart_child(
        mode: &str,
        database_url: &str,
        schema: &str,
        match_id: Option<Uuid>,
    ) -> std::io::Result<ProcessExecution> {
        let mut command = ProcessCommand::new(std::env::current_exe()?);
        command
            .args(["--exact", PROCESS_RESTART_CHILD_TEST, "--nocapture"])
            .env(PROCESS_RESTART_MODE_ENV, mode)
            .env(PROCESS_RESTART_SCHEMA_ENV, schema)
            .env("ABU_TEST_DATABASE_URL", database_url)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(match_id) = match_id {
            command.env(PROCESS_RESTART_MATCH_ID_ENV, match_id.to_string());
        }

        let mut child = command.spawn()?;
        let mut stdout = child.stdout.take().expect("child stdout is piped");
        let mut stderr = child.stderr.take().expect("child stderr is piped");
        let stdout_reader = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut stdout, &mut bytes).map(|_| bytes)
        });
        let stderr_reader = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut stderr, &mut bytes).map(|_| bytes)
        });

        let started_at = std::time::Instant::now();
        let mut timed_out = false;
        let mut termination_error = None;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if started_at.elapsed() >= PROCESS_RESTART_CHILD_TIMEOUT => {
                    timed_out = true;
                    if let Err(kill_error) = child.kill() {
                        termination_error = Some(match child.try_wait() {
                            Ok(Some(_)) => {
                                format!("child exited at timeout; kill returned {kill_error}")
                            }
                            Ok(None) => {
                                let wait_result = child.wait();
                                format!(
                                    "kill returned {kill_error}; waited for child: {wait_result:?}"
                                )
                            }
                            Err(wait_error) => {
                                let wait_result = child.wait();
                                format!("kill returned {kill_error}; status probe returned {wait_error}; wait: {wait_result:?}")
                            }
                        });
                    }
                    break;
                }
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(25)),
                Err(status_error) => {
                    let kill_result = child.kill();
                    let wait_result = child.wait();
                    let _ = stdout_reader.join();
                    let _ = stderr_reader.join();
                    return Err(std::io::Error::new(
                        status_error.kind(),
                        format!("child status probe failed: {status_error}; kill: {kill_result:?}; wait: {wait_result:?}"),
                    ));
                }
            }
        }

        let status = match child.wait() {
            Ok(status) => status,
            Err(wait_error) => {
                let kill_result = child.kill();
                let retry_wait = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(std::io::Error::new(
                    wait_error.kind(),
                    format!("waiting for child failed: {wait_error}; kill: {kill_result:?}; retry wait: {retry_wait:?}"),
                ));
            }
        };
        let stdout = stdout_reader
            .join()
            .map_err(|_| std::io::Error::other("child stdout reader panicked"))??;
        let stderr = stderr_reader
            .join()
            .map_err(|_| std::io::Error::other("child stderr reader panicked"))??;
        Ok(ProcessExecution {
            output: ProcessOutput {
                status,
                stdout,
                stderr,
            },
            timed_out,
            termination_error,
        })
    }

    fn process_output_succeeded(output: &std::io::Result<ProcessExecution>) -> bool {
        output.as_ref().is_ok_and(|execution| {
            !execution.timed_out
                && execution.termination_error.is_none()
                && execution.output.status.success()
        })
    }

    fn process_output_contains_marker(
        output: &std::io::Result<ProcessExecution>,
        marker: &str,
    ) -> bool {
        output.as_ref().is_ok_and(|execution| {
            String::from_utf8_lossy(&execution.output.stdout)
                .lines()
                .any(|line| line == marker)
        })
    }

    fn process_output_details(output: &std::io::Result<ProcessExecution>) -> String {
        match output {
            Ok(execution) => format!(
                "status: {}\ntimed out: {}\ntermination error: {:?}\nstdout:\n{}\nstderr:\n{}",
                execution.output.status,
                execution.timed_out,
                execution.termination_error,
                String::from_utf8_lossy(&execution.output.stdout),
                String::from_utf8_lossy(&execution.output.stderr),
            ),
            Err(error) => format!("could not complete test subprocess: {error}"),
        }
    }

    #[tokio::test]
    async fn postgres_process_restart_child() {
        let Ok(mode) = std::env::var(PROCESS_RESTART_MODE_ENV) else {
            return;
        };
        let schema = std::env::var(PROCESS_RESTART_SCHEMA_ENV)
            .expect("process-restart child receives its isolated schema");
        let schema_suffix = schema
            .strip_prefix("abu_recovery_test_")
            .expect("process-restart child schema has the test prefix");
        assert_eq!(schema_suffix.len(), 32);
        assert!(schema_suffix.bytes().all(|byte| byte.is_ascii_hexdigit()));

        let database_url = test_database_url();
        let options = PgConnectOptions::from_str(&database_url)
            .unwrap_or_else(|_| panic!("ABU_TEST_DATABASE_URL is not a valid PostgreSQL URL"))
            .options([("search_path", schema.as_str())]);
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect_with(options)
            .await
            .unwrap_or_else(|_| panic!("could not connect to isolated PostgreSQL test schema"));
        let current_schema: String = sqlx::query_scalar("SELECT current_schema()")
            .fetch_one(&pool)
            .await
            .expect("isolated schema is selected for every process connection");
        assert_eq!(current_schema, schema);

        let completion_marker = match mode.as_str() {
            "seed" => {
                let plugin = reference_plugin();
                let state = test_state(pool.clone(), plugin.clone());
                let (match_id, accounts, runtime) = seed_active_match(&pool, &plugin).await;
                apply_commands(&state, match_id, &accounts, &runtime, 67).await;
                let checkpoint_seq: Option<i64> = sqlx::query_scalar(
                    "SELECT checkpoint_seq FROM abu_matches WHERE match_id = $1",
                )
                .bind(match_id)
                .fetch_one(&pool)
                .await
                .expect("seeded checkpoint sequence reads");
                assert_eq!(checkpoint_seq, Some(64));
                drop(runtime);
                drop(state);
                format!("{PROCESS_RESTART_COMPLETION_PREFIX}:seed:{schema}:{match_id}")
            }
            "recover" => {
                let match_id = Uuid::parse_str(
                    &std::env::var(PROCESS_RESTART_MATCH_ID_ENV)
                        .expect("recovery child receives the seeded match ID"),
                )
                .expect("seeded match ID is a UUID");
                let recovered = test_state(pool.clone(), reference_plugin());
                let mut telemetry = RecoveryTelemetry::default();
                recovered
                    .recover_active_matches_inner(&mut telemetry)
                    .await
                    .expect("fresh process recovers the active match");
                assert_eq!(telemetry.active_matches, 1);
                assert_eq!(telemetry.restored_matches, 1);
                assert_eq!(telemetry.tail_commands_replayed, 3);
                assert_eq!(telemetry.phase, RecoveryPhase::RuntimePublish);

                let runtime = recovered
                    .matches
                    .read()
                    .await
                    .get(&match_id)
                    .cloned()
                    .expect("fresh process publishes the recovered runtime");
                let session = runtime.session.lock().await;
                assert_eq!(session.server_seq(), 67);
                assert_eq!(session.replay().commands.len(), 67);
                assert_eq!(runtime.checkpoint_seq(), Some(64));
                let stored_state_hash: String =
                    sqlx::query_scalar("SELECT state_hash FROM abu_matches WHERE match_id = $1")
                        .bind(match_id)
                        .fetch_one(&pool)
                        .await
                        .expect("stored final state hash reads");
                assert_eq!(session.snapshot().state_hash.to_string(), stored_state_hash);
                drop(session);
                drop(runtime);
                drop(recovered);
                format!("{PROCESS_RESTART_COMPLETION_PREFIX}:recover:{schema}:{match_id}")
            }
            _ => panic!("unsupported process-restart child mode"),
        };

        pool.close().await;
        println!("{completion_marker}");
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_command_insert_failure_rolls_back_database_and_runtime_state() {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin.clone());
        let (match_id, accounts, runtime) = seed_active_match(&database.pool, &plugin).await;
        apply_commands(&state, match_id, &accounts, &runtime, 1).await;

        let (before_snapshot, before_replay, before_ids, before_seq) = {
            let session = runtime.session.lock().await;
            (
                session.snapshot(),
                session.replay(),
                session.checkpoint_command_ids(),
                session.server_seq(),
            )
        };
        let before_delayed = runtime.delayed.read().await.clone();
        let before_checkpoint_seq = runtime.checkpoint_seq();
        let before_row = sqlx::query(
            "SELECT server_seq, state_hash, snapshot, replay, checkpoint_seq, checkpoint_bytes, \
                    checkpoint_hash, checkpoint_state_hash \
             FROM abu_matches WHERE match_id = $1",
        )
        .bind(match_id)
        .fetch_one(&database.pool)
        .await
        .expect("match row exists before injected failure");
        let mut player_updates = runtime.players.subscribe();

        sqlx::query(
            "CREATE FUNCTION reject_test_sequence_two() RETURNS trigger \
             LANGUAGE plpgsql AS $$ BEGIN \
                 IF NEW.server_seq = 2 THEN RAISE EXCEPTION 'intentional test failure'; END IF; \
                 RETURN NEW; \
             END $$",
        )
        .execute(&database.pool)
        .await
        .expect("failure trigger function installs");
        sqlx::query(
            "CREATE TRIGGER reject_test_sequence_two \
             BEFORE INSERT ON abu_match_commands \
             FOR EACH ROW EXECUTE FUNCTION reject_test_sequence_two()",
        )
        .execute(&database.pool)
        .await
        .expect("failure trigger installs");

        let result = state
            .apply_public_command(
                match_id,
                &runtime,
                accounts[1],
                1,
                "command-that-rolls-back",
                1,
                Command::LockShop,
            )
            .await;
        assert!(matches!(result, Err(PublicApiError::Unavailable)));

        let session = runtime.session.lock().await;
        assert_eq!(session.snapshot(), before_snapshot);
        assert_eq!(session.replay(), before_replay);
        assert_eq!(session.checkpoint_command_ids(), before_ids);
        assert_eq!(session.server_seq(), before_seq);
        drop(session);
        assert_eq!(runtime.checkpoint_seq(), before_checkpoint_seq);
        {
            let delayed = runtime.delayed.read().await;
            assert_eq!(delayed.server_seq, before_delayed.server_seq);
            assert_eq!(delayed.snapshot, before_delayed.snapshot);
            assert_eq!(delayed.available, before_delayed.available);
        }
        assert!(matches!(
            player_updates.try_recv(),
            Err(TryRecvError::Empty)
        ));

        let after_row = sqlx::query(
            "SELECT server_seq, state_hash, snapshot, replay, checkpoint_seq, checkpoint_bytes, \
                    checkpoint_hash, checkpoint_state_hash \
             FROM abu_matches WHERE match_id = $1",
        )
        .bind(match_id)
        .fetch_one(&database.pool)
        .await
        .expect("match row remains readable after rollback");
        let before_db_state = (
            before_row
                .try_get::<i64, _>("server_seq")
                .expect("server sequence decodes"),
            before_row
                .try_get::<String, _>("state_hash")
                .expect("state hash decodes"),
            before_row
                .try_get::<serde_json::Value, _>("snapshot")
                .expect("snapshot decodes"),
            before_row
                .try_get::<serde_json::Value, _>("replay")
                .expect("replay decodes"),
            before_row
                .try_get::<Option<i64>, _>("checkpoint_seq")
                .expect("checkpoint sequence decodes"),
            before_row
                .try_get::<Option<Vec<u8>>, _>("checkpoint_bytes")
                .expect("checkpoint bytes decode"),
            before_row
                .try_get::<Option<String>, _>("checkpoint_hash")
                .expect("checkpoint hash decodes"),
            before_row
                .try_get::<Option<String>, _>("checkpoint_state_hash")
                .expect("checkpoint state hash decodes"),
        );
        let after_db_state = (
            after_row
                .try_get::<i64, _>("server_seq")
                .expect("server sequence decodes"),
            after_row
                .try_get::<String, _>("state_hash")
                .expect("state hash decodes"),
            after_row
                .try_get::<serde_json::Value, _>("snapshot")
                .expect("snapshot decodes"),
            after_row
                .try_get::<serde_json::Value, _>("replay")
                .expect("replay decodes"),
            after_row
                .try_get::<Option<i64>, _>("checkpoint_seq")
                .expect("checkpoint sequence decodes"),
            after_row
                .try_get::<Option<Vec<u8>>, _>("checkpoint_bytes")
                .expect("checkpoint bytes decode"),
            after_row
                .try_get::<Option<String>, _>("checkpoint_hash")
                .expect("checkpoint hash decodes"),
            after_row
                .try_get::<Option<String>, _>("checkpoint_state_hash")
                .expect("checkpoint state hash decodes"),
        );
        assert_eq!(before_db_state, after_db_state);
        let command_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM abu_match_commands WHERE match_id = $1")
                .bind(match_id)
                .fetch_one(&database.pool)
                .await
                .expect("command count reads after rollback");
        assert_eq!(command_count, 1);

        drop(runtime);
        drop(state);
        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_fresh_state_recovers_checkpoint_and_replays_only_three_tail_commands() {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin.clone());
        let (match_id, accounts, runtime) = seed_active_match(&database.pool, &plugin).await;
        apply_commands(&state, match_id, &accounts, &runtime, 67).await;
        let stored_checkpoint_seq: Option<i64> =
            sqlx::query_scalar("SELECT checkpoint_seq FROM abu_matches WHERE match_id = $1")
                .bind(match_id)
                .fetch_one(&database.pool)
                .await
                .expect("checkpoint sequence reads");
        assert_eq!(stored_checkpoint_seq, Some(64));
        drop(runtime);
        drop(state);

        let recovered = test_state(database.pool.clone(), plugin);
        let mut telemetry = RecoveryTelemetry::default();
        recovered
            .recover_active_matches_inner(&mut telemetry)
            .await
            .expect("fresh server state recovers the active match");
        assert_eq!(telemetry.active_matches, 1);
        assert_eq!(telemetry.restored_matches, 1);
        assert_eq!(telemetry.tail_commands_replayed, 3);
        assert_eq!(telemetry.phase, RecoveryPhase::RuntimePublish);

        let runtime = recovered
            .matches
            .read()
            .await
            .get(&match_id)
            .cloned()
            .expect("recovered runtime is published");
        let session = runtime.session.lock().await;
        assert_eq!(session.server_seq(), 67);
        assert_eq!(session.replay().commands.len(), 67);
        assert_eq!(runtime.checkpoint_seq(), Some(64));
        let stored_state_hash: String =
            sqlx::query_scalar("SELECT state_hash FROM abu_matches WHERE match_id = $1")
                .bind(match_id)
                .fetch_one(&database.pool)
                .await
                .expect("stored final hash reads");
        assert_eq!(session.snapshot().state_hash.to_string(), stored_state_hash);
        drop(session);

        drop(runtime);
        drop(recovered);
        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_process_restart_recovers_checkpoint_and_tail_after_process_exit() {
        let database = TestDatabase::new().await;
        let seed_output =
            run_process_restart_child("seed", &database.database_url, &database.schema, None);
        let seeded_match_ids_result = sqlx::query_scalar::<_, Uuid>(
            "SELECT match_id FROM abu_matches WHERE status = 'active'",
        )
        .fetch_all(&database.pool)
        .await;
        let mut failures = Vec::new();
        if !process_output_succeeded(&seed_output) {
            failures.push(format!(
                "seed process failed:\n{}",
                process_output_details(&seed_output),
            ));
        }

        let seeded_match_ids = match seeded_match_ids_result {
            Ok(match_ids) => match_ids,
            Err(error) => {
                failures.push(format!("query for seeded matches failed: {error}"));
                Vec::new()
            }
        };
        if seeded_match_ids.len() != 1 {
            failures.push(format!(
                "seed process must persist exactly one active match; found {}",
                seeded_match_ids.len(),
            ));
        }
        let match_id = (seeded_match_ids.len() == 1).then(|| seeded_match_ids[0]);
        let checkpoint_result = if let Some(match_id) = match_id {
            Some(
                sqlx::query_scalar::<_, Option<i64>>(
                    "SELECT checkpoint_seq FROM abu_matches WHERE match_id = $1",
                )
                .bind(match_id)
                .fetch_one(&database.pool)
                .await,
            )
        } else {
            None
        };
        let checkpoint_seq = match checkpoint_result {
            Some(Ok(checkpoint_seq)) => checkpoint_seq,
            Some(Err(error)) => {
                failures.push(format!("query for seeded checkpoint failed: {error}"));
                None
            }
            None => None,
        };
        if checkpoint_seq != Some(64) {
            failures.push(format!(
                "seeded checkpoint must be sequence 64; found {checkpoint_seq:?}"
            ));
        }

        let seed_marker = match_id.map(|match_id| {
            format!(
                "{PROCESS_RESTART_COMPLETION_PREFIX}:seed:{}:{match_id}",
                database.schema
            )
        });
        let seed_marker_present = seed_marker
            .as_deref()
            .is_some_and(|marker| process_output_contains_marker(&seed_output, marker));
        if !seed_marker_present {
            failures.push("seed child completion marker is missing".to_owned());
        }

        let seed_complete = process_output_succeeded(&seed_output)
            && match_id.is_some()
            && checkpoint_seq == Some(64)
            && seed_marker_present;
        let recover_output = if seed_complete {
            Some(run_process_restart_child(
                "recover",
                &database.database_url,
                &database.schema,
                match_id,
            ))
        } else {
            None
        };
        if seed_complete {
            match &recover_output {
                Some(output) if process_output_succeeded(output) => {
                    let marker = format!(
                        "{PROCESS_RESTART_COMPLETION_PREFIX}:recover:{}:{}",
                        database.schema,
                        match_id.expect("complete seed has a match ID"),
                    );
                    if !process_output_contains_marker(output, &marker) {
                        failures.push("recovery child completion marker is missing".to_owned());
                    }
                }
                Some(output) => failures.push(format!(
                    "recovery process failed:\n{}",
                    process_output_details(output),
                )),
                None => failures.push("recovery child was not started".to_owned()),
            }
        }

        if let Err(error) = database.finish_result().await {
            failures.push(format!("isolated schema cleanup failed: {error}"));
        }
        assert!(
            failures.is_empty(),
            "PostgreSQL process-restart checks failed:\n{}",
            failures.join("\n\n"),
        );
    }

    #[derive(Clone, Copy)]
    enum PrefixCorruption {
        MissingRow,
        AlteredCommand,
        ReassignedParticipant,
        AlteredCheckpointBoundaryHash,
    }

    impl PrefixCorruption {
        fn label(self) -> &'static str {
            match self {
                Self::MissingRow => "missing command row",
                Self::AlteredCommand => "altered command payload",
                Self::ReassignedParticipant => "reassigned valid participant",
                Self::AlteredCheckpointBoundaryHash => "altered checkpoint boundary hash",
            }
        }
    }

    async fn assert_prefix_corruption_fails_closed(corruption: PrefixCorruption) {
        let database = TestDatabase::new().await;
        let plugin = reference_plugin();
        let state = test_state(database.pool.clone(), plugin.clone());
        let (match_id, accounts, runtime) = seed_active_match(&database.pool, &plugin).await;
        apply_commands(&state, match_id, &accounts, &runtime, 67).await;
        drop(runtime);
        drop(state);

        match corruption {
            PrefixCorruption::MissingRow => {
                sqlx::query(
                    "DELETE FROM abu_match_commands WHERE match_id = $1 AND server_seq = 10",
                )
                .bind(match_id)
                .execute(&database.pool)
                .await
                .expect("prefix row deletes");
            }
            PrefixCorruption::AlteredCommand => {
                sqlx::query(
                    "UPDATE abu_match_commands SET command = $3 \
                     WHERE match_id = $1 AND server_seq = $2",
                )
                .bind(match_id)
                .bind(10_i64)
                .bind(serde_json::to_value(Command::UnlockShop).expect("command serializes"))
                .execute(&database.pool)
                .await
                .expect("prefix payload changes");
            }
            PrefixCorruption::ReassignedParticipant => {
                sqlx::query(
                    "UPDATE abu_match_commands SET player_id = $3, account_id = $4 \
                     WHERE match_id = $1 AND server_seq = $2",
                )
                .bind(match_id)
                .bind(10_i64)
                .bind(2_i16)
                .bind(accounts[2])
                .execute(&database.pool)
                .await
                .expect("prefix row is reassigned to another valid seat");
            }
            PrefixCorruption::AlteredCheckpointBoundaryHash => {
                sqlx::query(
                    "UPDATE abu_match_commands SET state_hash = 'tampered-boundary-hash' \
                     WHERE match_id = $1 AND server_seq = 64",
                )
                .bind(match_id)
                .execute(&database.pool)
                .await
                .expect("checkpoint boundary hash changes");
            }
        }

        let recovered = test_state(database.pool.clone(), plugin);
        let mut telemetry = RecoveryTelemetry::default();
        let result = recovered.recover_active_matches_inner(&mut telemetry).await;
        assert!(
            matches!(result, Err(PublicServerStartupError::RecoveryUnavailable)),
            "{} corruption fails recovery",
            corruption.label()
        );
        assert_eq!(telemetry.phase, RecoveryPhase::CheckpointPrefixAudit);
        assert_eq!(telemetry.restored_matches, 0);
        assert!(
            recovered.matches.read().await.is_empty(),
            "{} corruption does not publish a runtime",
            corruption.label()
        );

        drop(recovered);
        database.finish().await;
    }

    #[tokio::test]
    #[ignore = "requires ABU_TEST_DATABASE_URL pointing at a disposable loopback PostgreSQL database"]
    async fn postgres_checkpoint_prefix_corruption_fails_closed_before_runtime_publish() {
        for corruption in [
            PrefixCorruption::MissingRow,
            PrefixCorruption::AlteredCommand,
            PrefixCorruption::ReassignedParticipant,
            PrefixCorruption::AlteredCheckpointBoundaryHash,
        ] {
            assert_prefix_corruption_fails_closed(corruption).await;
        }
    }
}
