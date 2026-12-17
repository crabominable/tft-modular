use std::collections::BTreeMap;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use crate::{hex_mod_hash, SessionError};
use axum::{
    extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode, Uri},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use engine_core::{Phase, ValidatedPlugin};
use multiplayer_protocol::{
    decode_client, encode_server, ClientMessage, ServerMessage, PROTOCOL_VERSION,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::broadcast;
use uuid::Uuid;

pub const DEFAULT_BIND_ADDR: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 8787);
pub const DEFAULT_MAX_ROOMS: usize = 64;
pub const DEFAULT_ROOM_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// HTTP room creation may carry a gameplay-only JSON bundle. WebSocket frames
/// keep their smaller protocol limit; uploads need a separate bounded budget.
pub const MAX_ROOM_REQUEST_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_PACK_ENTRIES: usize = 1024;
pub const MAX_PACK_PATH_LENGTH: usize = 512;
pub const MAX_PACK_BYTES: usize = 52_428_800;
pub const MAX_ROOM_HTTP_BODY_BYTES: usize = 75 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum LocalServerError {
    NonLoopbackBind(SocketAddr),
    InvalidRoomCapacity,
    InvalidRoomIdleTimeout,
    InvalidIdentity,
    InvalidParticipants,
    InvalidModHash,
    InvalidContentHash,
    InvalidPackFiles,
    InvalidPlugin,
    PluginNotFound,
    RoomCapacity,
    RoomNotFound,
    RoomForbidden,
}

impl fmt::Display for LocalServerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NonLoopbackBind(address) => {
                write!(f, "non-loopback bind rejected: {address}")
            }
            Self::InvalidRoomCapacity => write!(f, "max_rooms must be greater than zero"),
            Self::InvalidRoomIdleTimeout => {
                write!(f, "room_idle_timeout must be greater than zero")
            }
            Self::InvalidIdentity => write!(f, "test identity is invalid"),
            Self::InvalidParticipants => write!(f, "room participants must be distinct"),
            Self::InvalidModHash => {
                write!(f, "mod hash must be a 64-character hexadecimal SHA-256")
            }
            Self::InvalidContentHash => {
                write!(f, "content_hash must be a 64-character hexadecimal SHA-256")
            }
            Self::InvalidPackFiles => write!(
                f,
                "pack_files is invalid, contains unsafe paths, invalid base64, or exceeds limits"
            ),
            Self::InvalidPlugin => write!(
                f,
                "plugin bundle is invalid or exceeds the room upload limit"
            ),
            Self::PluginNotFound => {
                write!(f, "requested plugin is not registered on this local server")
            }
            Self::RoomCapacity => write!(f, "room capacity reached"),
            Self::RoomNotFound => write!(f, "room not found"),
            Self::RoomForbidden => write!(f, "identity is not assigned to this room"),
        }
    }
}

impl std::error::Error for LocalServerError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalServerConfig {
    pub bind_addr: SocketAddr,
    pub max_rooms: usize,
    pub room_idle_timeout: Duration,
}

impl Default for LocalServerConfig {
    fn default() -> Self {
        Self {
            bind_addr: DEFAULT_BIND_ADDR,
            max_rooms: DEFAULT_MAX_ROOMS,
            room_idle_timeout: DEFAULT_ROOM_IDLE_TIMEOUT,
        }
    }
}

impl LocalServerConfig {
    pub fn validate(&self) -> Result<(), LocalServerError> {
        if !self.bind_addr.ip().is_loopback() {
            return Err(LocalServerError::NonLoopbackBind(self.bind_addr));
        }
        if self.max_rooms == 0 {
            return Err(LocalServerError::InvalidRoomCapacity);
        }
        if self.room_idle_timeout.is_zero() {
            return Err(LocalServerError::InvalidRoomIdleTimeout);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalRoomStatus {
    Waiting,
    Active,
    Finished,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreatedRoom {
    pub room_id: String,
    pub player_id: u8,
    pub opponent_id: String,
    pub status: LocalRoomStatus,
    pub server_seq: u64,
    pub mod_hash: String,
    pub content_hash: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomView {
    pub room_id: String,
    pub player_id: u8,
    pub opponent_id: String,
    pub status: LocalRoomStatus,
    pub server_seq: u64,
    pub mod_hash: String,
    pub content_hash: Option<String>,
    pub bundle: Option<Value>,
    pub pack_files: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Deserialize)]
struct CreateRoomRequest {
    opponent_id: String,
    mod_hash: Option<String>,
    bundle: Option<Value>,
    content_hash: Option<String>,
    pack_files: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Deserialize)]
struct WebSocketIdentityQuery {
    identity: Option<String>,
}

#[derive(Debug, Serialize)]
struct HealthResponse {
    status: &'static str,
    transport: &'static str,
}

#[derive(Debug, Serialize)]
struct RoomHttpResponse {
    room_id: String,
    player_id: u8,
    opponent_id: String,
    status: &'static str,
    server_seq: u64,
    mod_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bundle: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pack_files: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Serialize)]
struct CreatedRoomHttpResponse {
    room_id: String,
    player_id: u8,
    opponent_id: String,
    status: &'static str,
    server_seq: u64,
    mod_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_hash: Option<String>,
}

#[derive(Debug, Serialize)]
struct ErrorResponse {
    code: &'static str,
    message: &'static str,
    retryable: bool,
}

pub(crate) struct LocalRoom {
    pub(crate) participants: [String; 2],
    pub(crate) session: super::AuthoritativeMatch,
    pub(crate) connection_counts: [usize; 2],
    pub(crate) last_activity: Instant,
    pub(crate) broadcast: broadcast::Sender<ServerMessage>,
    pub(crate) bundle: Option<Value>,
    pub(crate) content_hash: Option<String>,
    pub(crate) pack_files: Option<BTreeMap<String, String>>,
}

#[derive(Clone)]
pub struct LocalServerState {
    plugin: Arc<ValidatedPlugin>,
    plugins: Arc<RwLock<BTreeMap<String, Arc<ValidatedPlugin>>>>,
    rooms: Arc<RwLock<BTreeMap<String, Arc<Mutex<LocalRoom>>>>>,
    config: LocalServerConfig,
}

impl LocalServerState {
    pub fn new(
        plugin: ValidatedPlugin,
        config: LocalServerConfig,
    ) -> Result<Self, LocalServerError> {
        config.validate()?;
        let plugin = Arc::new(plugin);
        let default_hash = hex_mod_hash(plugin.mod_hash());
        let mut plugins = BTreeMap::new();
        plugins.insert(default_hash, plugin.clone());
        Ok(Self {
            plugin,
            plugins: Arc::new(RwLock::new(plugins)),
            rooms: Arc::new(RwLock::new(BTreeMap::new())),
            config,
        })
    }

    pub fn cleanup_expired_rooms(&self) -> usize {
        self.cleanup_expired_rooms_at(Instant::now())
    }

    pub fn cleanup_expired_rooms_at(&self, now: Instant) -> usize {
        let mut rooms = self
            .rooms
            .write()
            .expect("room registry lock is not poisoned");
        let expired_room_ids = rooms
            .iter()
            .filter_map(|(room_id, room)| {
                let locked = room.try_lock().ok()?;
                if locked.connection_counts.iter().any(|count| *count > 0) {
                    return None;
                }
                let idle_for = now.checked_duration_since(locked.last_activity)?;
                (idle_for >= self.config.room_idle_timeout).then(|| room_id.clone())
            })
            .collect::<Vec<_>>();
        let removed = expired_room_ids.len();
        for room_id in expired_room_ids {
            rooms.remove(&room_id);
        }
        removed
    }

    pub fn create_room(
        &self,
        creator: &str,
        opponent: &str,
    ) -> Result<CreatedRoom, LocalServerError> {
        self.create_room_with_plugin(creator, opponent, self.plugin.clone(), None, None, None)
    }

    /// Create a room with a validated plugin selected by its canonical hash.
    /// The old `create_room` method remains the compatibility path for the
    /// built-in reference pack and existing callers.
    fn create_room_with_plugin(
        &self,
        creator: &str,
        opponent: &str,
        plugin: Arc<ValidatedPlugin>,
        bundle: Option<Value>,
        content_hash: Option<String>,
        pack_files: Option<BTreeMap<String, String>>,
    ) -> Result<CreatedRoom, LocalServerError> {
        validate_identity(creator)?;
        validate_identity(opponent)?;
        if creator == opponent {
            return Err(LocalServerError::InvalidParticipants);
        }
        let mut rooms = self
            .rooms
            .write()
            .expect("room registry lock is not poisoned");
        if rooms.len() >= self.config.max_rooms {
            return Err(LocalServerError::RoomCapacity);
        }
        let room_uuid = Uuid::new_v4();
        let room_id = room_uuid.simple().to_string();
        let seed_bytes: [u8; 8] = room_uuid.as_bytes()[..8]
            .try_into()
            .expect("UUID always has at least eight bytes");
        let seed = u64::from_le_bytes(seed_bytes);
        let (broadcast, _) = broadcast::channel(32);
        let last_activity = Instant::now();
        let session = super::AuthoritativeMatch::new(
            room_id.clone(),
            plugin.as_ref().clone(),
            seed,
            [creator.to_owned(), opponent.to_owned()],
        )
        .map_err(|_| LocalServerError::InvalidParticipants)?;
        rooms.insert(
            room_id.clone(),
            Arc::new(Mutex::new(LocalRoom {
                participants: [creator.to_owned(), opponent.to_owned()],
                session,
                connection_counts: [0, 0],
                last_activity,
                broadcast,
                bundle,
                content_hash: content_hash.clone(),
                pack_files,
            })),
        );
        Ok(CreatedRoom {
            room_id,
            player_id: 0,
            opponent_id: opponent.to_owned(),
            status: LocalRoomStatus::Waiting,
            server_seq: 0,
            mod_hash: hex_mod_hash(plugin.mod_hash()),
            content_hash,
        })
    }

    fn resolve_plugin(
        &self,
        requested_hash: Option<&str>,
        bundle: Option<&Value>,
    ) -> Result<(Arc<ValidatedPlugin>, Option<Value>), LocalServerError> {
        let requested_hash = requested_hash.map(normalize_mod_hash).transpose()?;
        if let Some(bundle) = bundle {
            let encoded =
                serde_json::to_string(bundle).map_err(|_| LocalServerError::InvalidPlugin)?;
            if encoded.len() > MAX_ROOM_REQUEST_BYTES {
                return Err(LocalServerError::InvalidPlugin);
            }
            let plugin = ValidatedPlugin::from_json(&encoded)
                .map_err(|_| LocalServerError::InvalidPlugin)?;
            let actual_hash = hex_mod_hash(plugin.mod_hash());
            if requested_hash
                .as_deref()
                .is_some_and(|hash| hash != actual_hash)
            {
                return Err(LocalServerError::InvalidModHash);
            }
            let plugin = Arc::new(plugin);
            self.plugins
                .write()
                .expect("plugin registry lock is not poisoned")
                .insert(actual_hash, plugin.clone());
            return Ok((plugin, Some(bundle.clone())));
        }

        let hash = requested_hash.unwrap_or_else(|| hex_mod_hash(self.plugin.mod_hash()));
        let plugin = self
            .plugins
            .read()
            .expect("plugin registry lock is not poisoned")
            .get(&hash)
            .cloned()
            .ok_or(LocalServerError::PluginNotFound)?;
        Ok((plugin, None))
    }

    pub fn create_room_for_request(
        &self,
        creator: &str,
        opponent: &str,
        requested_hash: Option<&str>,
        bundle: Option<&Value>,
    ) -> Result<CreatedRoom, LocalServerError> {
        self.create_room_for_envelope(creator, opponent, requested_hash, bundle, None, None)
    }

    pub fn create_room_for_envelope(
        &self,
        creator: &str,
        opponent: &str,
        requested_hash: Option<&str>,
        bundle: Option<&Value>,
        content_hash: Option<&str>,
        pack_files: Option<BTreeMap<String, String>>,
    ) -> Result<CreatedRoom, LocalServerError> {
        let content_hash = content_hash.map(normalize_content_hash).transpose()?;
        match (&content_hash, &pack_files) {
            (Some(_), None) => return Err(LocalServerError::InvalidPackFiles),
            (None, Some(_)) => return Err(LocalServerError::InvalidContentHash),
            _ => {}
        }
        if let Some(ref files) = pack_files {
            validate_pack_files(files)?;
        }
        let (plugin, bundle) = self.resolve_plugin(requested_hash, bundle)?;
        self.create_room_with_plugin(creator, opponent, plugin, bundle, content_hash, pack_files)
    }

    pub fn room_view(&self, identity: &str, room_id: &str) -> Result<RoomView, LocalServerError> {
        validate_identity(identity)?;
        let room = self.room_for(identity, room_id)?;
        let room = room.lock().expect("room lock is not poisoned");
        let player_id = seat_for(&room.participants, identity)?;
        let opponent_id = room.participants[1 - player_id as usize].clone();
        Ok(RoomView {
            room_id: room_id.to_owned(),
            player_id,
            opponent_id,
            status: room_status(&room),
            server_seq: room.session.server_seq(),
            mod_hash: room.session.replay().mod_hash,
            content_hash: room.content_hash.clone(),
            bundle: room.bundle.clone(),
            pack_files: room.pack_files.clone(),
        })
    }

    pub(crate) fn room_for(
        &self,
        identity: &str,
        room_id: &str,
    ) -> Result<Arc<Mutex<LocalRoom>>, LocalServerError> {
        let room = self
            .rooms
            .read()
            .expect("room registry lock is not poisoned")
            .get(room_id)
            .cloned()
            .ok_or(LocalServerError::RoomNotFound)?;
        let contains_identity = room
            .lock()
            .expect("room lock is not poisoned")
            .participants
            .iter()
            .any(|participant| participant == identity);
        if !contains_identity {
            return Err(LocalServerError::RoomForbidden);
        }
        Ok(room)
    }

    fn room_by_id(&self, room_id: &str) -> Result<Arc<Mutex<LocalRoom>>, LocalServerError> {
        self.rooms
            .read()
            .expect("room registry lock is not poisoned")
            .get(room_id)
            .cloned()
            .ok_or(LocalServerError::RoomNotFound)
    }
}

pub fn local_router(state: LocalServerState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/rooms", post(create_room))
        .route("/v1/rooms/{room_id}", get(get_room))
        .route("/v1/rooms/{room_id}/ws", get(websocket))
        .layer(axum::middleware::from_fn(local_cors))
        .layer(axum::extract::DefaultBodyLimit::max(
            MAX_ROOM_HTTP_BODY_BYTES,
        ))
        .with_state(state)
}

const LOCAL_WEB_ORIGINS: [&str; 2] = ["http://localhost:5173", "http://127.0.0.1:5173"];

async fn local_cors(request: Request<axum::body::Body>, next: Next) -> Response {
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    let allowed = origin
        .filter(|value| LOCAL_WEB_ORIGINS.contains(value))
        .map(str::to_owned);
    if request.method() == Method::OPTIONS {
        let mut response = StatusCode::NO_CONTENT.into_response();
        add_cors_headers(response.headers_mut(), allowed.as_deref());
        return response;
    }
    let mut response = next.run(request).await;
    add_cors_headers(response.headers_mut(), allowed.as_deref());
    response
}

fn add_cors_headers(headers: &mut HeaderMap, origin: Option<&str>) {
    let Some(origin) = origin else { return };
    if let Ok(value) = HeaderValue::from_str(origin) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("content-type, x-tft-test-player"),
        );
    }
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        transport: "local_loopback",
    })
}

async fn create_room(
    State(state): State<LocalServerState>,
    headers: HeaderMap,
    Json(request): Json<CreateRoomRequest>,
) -> Result<(StatusCode, Json<CreatedRoomHttpResponse>), LocalHttpError> {
    let creator = test_identity(&headers)?;
    let room = state.create_room_for_envelope(
        creator,
        &request.opponent_id,
        request.mod_hash.as_deref(),
        request.bundle.as_ref(),
        request.content_hash.as_deref(),
        request.pack_files,
    )?;
    Ok((
        StatusCode::CREATED,
        Json(CreatedRoomHttpResponse {
            room_id: room.room_id,
            player_id: room.player_id,
            opponent_id: room.opponent_id,
            status: status_text(room.status),
            server_seq: room.server_seq,
            mod_hash: room.mod_hash,
            content_hash: room.content_hash,
        }),
    ))
}

async fn get_room(
    State(state): State<LocalServerState>,
    Path(room_id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<RoomHttpResponse>, LocalHttpError> {
    let identity = test_identity(&headers)?;
    let room = state.room_view(identity, &room_id)?;
    Ok(Json(RoomHttpResponse {
        room_id: room.room_id,
        player_id: room.player_id,
        opponent_id: room.opponent_id,
        status: status_text(room.status),
        server_seq: room.server_seq,
        mod_hash: room.mod_hash,
        content_hash: room.content_hash,
        bundle: room.bundle,
        pack_files: room.pack_files,
    }))
}

async fn websocket(
    ws: WebSocketUpgrade,
    State(state): State<LocalServerState>,
    Path(room_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<WebSocketIdentityQuery>,
    uri: Uri,
) -> Result<impl IntoResponse, LocalHttpError> {
    let query_identity = query.identity.or_else(|| raw_query_identity(&uri));
    let requested_identity = websocket_identity(&headers, query_identity.as_deref())?;
    let room = match requested_identity.as_deref() {
        Some(identity) => state.room_for(identity, &room_id)?,
        None => state.room_by_id(&room_id)?,
    };
    Ok(ws.on_upgrade(move |socket| run_socket(socket, room, room_id, requested_identity)))
}

async fn run_socket(
    mut socket: WebSocket,
    room: Arc<Mutex<LocalRoom>>,
    room_id: String,
    requested_identity: Option<String>,
) {
    let hello = match receive_client(&mut socket).await {
        Ok(Some(hello)) => hello,
        Ok(None) => return,
        Err(()) => {
            let _ = send_error(
                &mut socket,
                "protocol_error",
                "first frame must be valid protocol hello",
                false,
            )
            .await;
            return;
        }
    };
    let ClientMessage::Hello {
        protocol_version,
        client_id,
        engine_version,
        api_version,
        mod_hash,
        ..
    } = hello
    else {
        let _ = send_error(
            &mut socket,
            "hello_required",
            "hello is required first",
            false,
        )
        .await;
        return;
    };

    let identity = requested_identity.unwrap_or_else(|| client_id.clone());
    let player_id = {
        let locked = room.lock().expect("room lock is not poisoned");
        seat_for(&locked.participants, &identity).ok()
    };
    let Some(player_id) = player_id else {
        let _ = send_error(
            &mut socket,
            "room_forbidden",
            "identity is not assigned to this room",
            false,
        )
        .await;
        return;
    };
    let (server_seq, expected_mod_hash) = {
        let mut locked = room.lock().expect("room lock is not poisoned");
        let replay = locked.session.replay();
        let server_seq = locked.session.server_seq();
        locked.connection_counts[player_id as usize] += 1;
        locked.last_activity = Instant::now();
        (server_seq, replay.mod_hash)
    };
    if protocol_version != PROTOCOL_VERSION
        || client_id != identity
        || engine_version != engine_core::engine_version()
        || api_version != engine_core::replay::REPLAY_API_VERSION
        || !mod_hash.eq_ignore_ascii_case(&expected_mod_hash)
    {
        let _ = send_error(
            &mut socket,
            "incompatible_hello",
            "hello does not match the local server",
            false,
        )
        .await;
        mark_disconnected(&room, player_id);
        return;
    }

    let mut updates = {
        let locked = room.lock().expect("room lock is not poisoned");
        locked.broadcast.subscribe()
    };
    let accepted = ServerMessage::HelloAccepted {
        protocol_version: PROTOCOL_VERSION,
        match_id: room_id.clone(),
        player_id,
        server_seq,
        mod_hash: expected_mod_hash,
        engine_version: engine_core::engine_version().to_owned(),
        api_version: engine_core::replay::REPLAY_API_VERSION.to_owned(),
    };
    if send_server(&mut socket, accepted).await.is_err() {
        mark_disconnected(&room, player_id);
        return;
    }
    let snapshot = {
        let locked = room.lock().expect("room lock is not poisoned");
        locked.session.resync(u64::MAX)
    };
    if let Some(snapshot) = snapshot {
        if send_server(&mut socket, snapshot).await.is_err() {
            mark_disconnected(&room, player_id);
            return;
        }
    }

    loop {
        tokio::select! {
            inbound = socket.recv() => {
                let Some(Ok(message)) = inbound else { break };
                let result = process_message(&room, &room_id, &identity, message).await;
                for response in result.direct {
                    if send_server(&mut socket, response).await.is_err() { break; }
                }
                for message in result.broadcast {
                    let _ = room.lock().expect("room lock is not poisoned").broadcast.send(message);
                }
                if result.close { break; }
            }
            update = updates.recv() => {
                match update {
                    Ok(message) => if send_server(&mut socket, message).await.is_err() { break; },
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let _ = send_error(&mut socket, "server_overloaded", "server update queue overflowed", true).await;
                        break;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
    mark_disconnected(&room, player_id);
}

struct ProcessResult {
    direct: Vec<ServerMessage>,
    broadcast: Vec<ServerMessage>,
    close: bool,
}

async fn process_message(
    room: &Arc<Mutex<LocalRoom>>,
    room_id: &str,
    identity: &str,
    message: WsMessage,
) -> ProcessResult {
    let text = match message {
        WsMessage::Text(text) => text,
        WsMessage::Close(_) => {
            return ProcessResult {
                direct: Vec::new(),
                broadcast: Vec::new(),
                close: true,
            }
        }
        WsMessage::Binary(_) | WsMessage::Ping(_) | WsMessage::Pong(_) => {
            return ProcessResult {
                direct: vec![error_message(
                    "unsupported_frame",
                    "only text protocol frames are accepted",
                    false,
                )],
                broadcast: Vec::new(),
                close: true,
            }
        }
    };
    let payload = match decode_client(text.as_bytes()) {
        Ok(payload) => payload,
        Err(_) => {
            return ProcessResult {
                direct: vec![error_message(
                    "protocol_error",
                    "message does not follow the protocol",
                    false,
                )],
                broadcast: Vec::new(),
                close: true,
            }
        }
    };
    match payload {
        ClientMessage::Hello { .. } => ProcessResult {
            direct: vec![error_message(
                "hello_already_completed",
                "hello was already completed",
                false,
            )],
            broadcast: Vec::new(),
            close: true,
        },
        ClientMessage::Command {
            match_id,
            command_id,
            expected_server_seq,
            command,
        } => {
            if match_id != room_id {
                return protocol_room_mismatch();
            }
            let mut locked = room.lock().expect("room lock is not poisoned");
            if !locked
                .connection_counts
                .iter()
                .all(|connection_count| *connection_count > 0)
            {
                return ProcessResult {
                    direct: vec![error_message(
                        "waiting_for_opponent",
                        "both participants must be connected",
                        true,
                    )],
                    broadcast: Vec::new(),
                    close: false,
                };
            }
            if locked.session.snapshot().phase == Phase::MatchEnd {
                return ProcessResult {
                    direct: vec![error_message(
                        "match_finished",
                        "match has already ended",
                        false,
                    )],
                    broadcast: Vec::new(),
                    close: false,
                };
            }
            let sequence_before = locked.session.server_seq();
            match locked
                .session
                .handle_command(identity, &command_id, expected_server_seq, command)
            {
                Ok(outcome) if outcome.server_seq() > sequence_before => ProcessResult {
                    direct: Vec::new(),
                    broadcast: outcome.messages().to_vec(),
                    close: false,
                },
                Ok(outcome) => ProcessResult {
                    direct: outcome.messages().to_vec(),
                    broadcast: Vec::new(),
                    close: false,
                },
                Err(SessionError::SequenceMismatch { .. }) => ProcessResult {
                    direct: vec![
                        error_message(
                            "stale_sequence",
                            "authoritative sequence has advanced",
                            true,
                        ),
                        locked
                            .session
                            .resync(expected_server_seq)
                            .expect("mismatched sequence requires snapshot"),
                    ],
                    broadcast: Vec::new(),
                    close: false,
                },
                Err(SessionError::CommandAlreadyAccepted { .. }) => ProcessResult {
                    direct: vec![error_message(
                        "command_already_accepted",
                        "command was already accepted; resync before retrying",
                        true,
                    )],
                    broadcast: Vec::new(),
                    close: false,
                },
                Err(SessionError::Core(_)) => ProcessResult {
                    direct: vec![error_message(
                        "command_rejected",
                        "command was rejected by the game rules",
                        false,
                    )],
                    broadcast: Vec::new(),
                    close: false,
                },
                Err(SessionError::CommandCacheFull) => ProcessResult {
                    direct: vec![error_message(
                        "command_cache_full",
                        "command retry cache is full",
                        true,
                    )],
                    broadcast: Vec::new(),
                    close: false,
                },
                Err(SessionError::UnknownParticipant | SessionError::InvalidParticipants) => {
                    ProcessResult {
                        direct: vec![error_message(
                            "room_forbidden",
                            "identity is not assigned to this room",
                            false,
                        )],
                        broadcast: Vec::new(),
                        close: true,
                    }
                }
            }
        }
        ClientMessage::Resync {
            match_id,
            after_server_seq,
        } => {
            if match_id != room_id {
                return protocol_room_mismatch();
            }
            let locked = room.lock().expect("room lock is not poisoned");
            ProcessResult {
                direct: locked
                    .session
                    .resync(after_server_seq)
                    .into_iter()
                    .collect(),
                broadcast: Vec::new(),
                close: false,
            }
        }
        ClientMessage::Ack { match_id, .. } => {
            if match_id != room_id {
                protocol_room_mismatch()
            } else {
                ProcessResult {
                    direct: Vec::new(),
                    broadcast: Vec::new(),
                    close: false,
                }
            }
        }
        ClientMessage::Leave { match_id } => {
            if match_id != room_id {
                protocol_room_mismatch()
            } else {
                ProcessResult {
                    direct: Vec::new(),
                    broadcast: Vec::new(),
                    close: true,
                }
            }
        }
    }
}

fn protocol_room_mismatch() -> ProcessResult {
    ProcessResult {
        direct: vec![error_message(
            "room_mismatch",
            "message room does not match socket room",
            false,
        )],
        broadcast: Vec::new(),
        close: false,
    }
}

fn error_message(code: &'static str, message: &'static str, retryable: bool) -> ServerMessage {
    ServerMessage::Error {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
    }
}

async fn receive_client(socket: &mut WebSocket) -> Result<Option<ClientMessage>, ()> {
    let Some(message) = socket.recv().await else {
        return Ok(None);
    };
    let message = message.map_err(|_| ())?;
    let WsMessage::Text(text) = message else {
        return Err(());
    };
    decode_client(text.as_bytes()).map(Some).map_err(|_| ())
}

async fn send_server(socket: &mut WebSocket, message: ServerMessage) -> Result<(), ()> {
    let payload = encode_server(&message).map_err(|_| ())?;
    socket
        .send(WsMessage::Text(
            String::from_utf8(payload).map_err(|_| ())?.into(),
        ))
        .await
        .map_err(|_| ())
}

async fn send_error(
    socket: &mut WebSocket,
    code: &'static str,
    message: &'static str,
    retryable: bool,
) -> Result<(), ()> {
    send_server(socket, error_message(code, message, retryable)).await
}

fn mark_disconnected(room: &Arc<Mutex<LocalRoom>>, player_id: u8) {
    let mut locked = room.lock().expect("room lock is not poisoned");
    let connection_count = &mut locked.connection_counts[player_id as usize];
    *connection_count = connection_count.saturating_sub(1);
    locked.last_activity = Instant::now();
}

fn test_identity(headers: &HeaderMap) -> Result<&str, LocalHttpError> {
    let value = headers
        .get("x-tft-test-player")
        .ok_or(LocalHttpError::MissingIdentity)?;
    let identity = value
        .to_str()
        .map_err(|_| LocalHttpError::Invalid(LocalServerError::InvalidIdentity))?;
    validate_identity(identity)?;
    Ok(identity)
}

fn websocket_identity(
    headers: &HeaderMap,
    query_identity: Option<&str>,
) -> Result<Option<String>, LocalHttpError> {
    if let Some(header_identity) = headers.get("x-tft-test-player") {
        let identity = header_identity
            .to_str()
            .map_err(|_| LocalHttpError::Invalid(LocalServerError::InvalidIdentity))?;
        validate_identity(identity)?;
        return Ok(Some(identity.to_owned()));
    }
    if let Some(protocols) = headers.get("sec-websocket-protocol") {
        let protocols = protocols
            .to_str()
            .map_err(|_| LocalHttpError::Invalid(LocalServerError::InvalidIdentity))?;
        if let Some(identity) = protocols
            .split(',')
            .map(str::trim)
            .find_map(|protocol| protocol.strip_prefix("tft-test-player."))
        {
            validate_identity(identity)?;
            return Ok(Some(identity.to_owned()));
        }
    }
    let Some(identity) = query_identity else {
        return Ok(None);
    };
    validate_identity(identity)?;
    Ok(Some(identity.to_owned()))
}

fn raw_query_identity(uri: &Uri) -> Option<String> {
    uri.query()?
        .split('&')
        .find_map(|part| part.strip_prefix("identity="))
        .filter(|identity| !identity.is_empty())
        .map(str::to_owned)
}

#[derive(Debug)]
enum LocalHttpError {
    MissingIdentity,
    Invalid(LocalServerError),
}

impl From<LocalServerError> for LocalHttpError {
    fn from(error: LocalServerError) -> Self {
        Self::Invalid(error)
    }
}

impl IntoResponse for LocalHttpError {
    fn into_response(self) -> axum::response::Response {
        let (status, body) = match self {
            Self::MissingIdentity => (
                StatusCode::UNAUTHORIZED,
                ErrorResponse {
                    code: "identity_required",
                    message: "X-TFT-Test-Player is required",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::InvalidIdentity) => (
                StatusCode::BAD_REQUEST,
                ErrorResponse {
                    code: "invalid_identity",
                    message: "test identity is invalid",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::InvalidParticipants) => (
                StatusCode::BAD_REQUEST,
                ErrorResponse {
                    code: "invalid_participants",
                    message: "room participants must be distinct",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::InvalidModHash) => (
                StatusCode::BAD_REQUEST,
                ErrorResponse {
                    code: "invalid_mod_hash",
                    message: "mod_hash must be a 64-character hexadecimal SHA-256",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::InvalidContentHash) => (
                StatusCode::BAD_REQUEST,
                ErrorResponse {
                    code: "invalid_content_hash",
                    message: "content_hash must be a 64-character hexadecimal SHA-256",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::InvalidPackFiles) => (
                StatusCode::BAD_REQUEST,
                ErrorResponse {
                    code: "invalid_pack_files",
                    message: "pack_files is invalid, contains unsafe paths, invalid base64, or exceeds limits",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::InvalidPlugin) => (
                StatusCode::BAD_REQUEST,
                ErrorResponse {
                    code: "invalid_plugin",
                    message: "the supplied pack failed validation or exceeds the room limit",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::PluginNotFound) => (
                StatusCode::NOT_FOUND,
                ErrorResponse {
                    code: "plugin_not_found",
                    message: "the requested pack is not registered on this local server",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::RoomCapacity) => (
                StatusCode::CONFLICT,
                ErrorResponse {
                    code: "room_capacity",
                    message: "room capacity reached",
                    retryable: true,
                },
            ),
            Self::Invalid(LocalServerError::RoomNotFound) => (
                StatusCode::NOT_FOUND,
                ErrorResponse {
                    code: "room_not_found",
                    message: "room not found",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::RoomForbidden) => (
                StatusCode::FORBIDDEN,
                ErrorResponse {
                    code: "room_forbidden",
                    message: "identity is not assigned to this room",
                    retryable: false,
                },
            ),
            Self::Invalid(LocalServerError::NonLoopbackBind(_))
            | Self::Invalid(LocalServerError::InvalidRoomCapacity)
            | Self::Invalid(LocalServerError::InvalidRoomIdleTimeout) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorResponse {
                    code: "server_configuration",
                    message: "local server configuration is invalid",
                    retryable: false,
                },
            ),
        };
        (status, Json(body)).into_response()
    }
}

fn validate_identity(identity: &str) -> Result<(), LocalServerError> {
    multiplayer_protocol::validate_test_identity(identity)
        .map_err(|_| LocalServerError::InvalidIdentity)
}

fn normalize_mod_hash(value: &str) -> Result<String, LocalServerError> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(LocalServerError::InvalidModHash);
    }
    Ok(value.to_ascii_lowercase())
}

pub fn normalize_content_hash(value: &str) -> Result<String, LocalServerError> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(LocalServerError::InvalidContentHash);
    }
    Ok(value.to_ascii_lowercase())
}

pub fn is_safe_pack_path(path: &str) -> bool {
    if path.is_empty() || path.len() > MAX_PACK_PATH_LENGTH {
        return false;
    }
    if path.contains('\\') || path.starts_with('/') || path.contains('\0') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
    }
    true
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, LocalServerError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err(LocalServerError::InvalidPackFiles);
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let mut buf = [0u8; 4];
        let mut pad_count = 0;
        for i in 0..4 {
            let b = chunk[i];
            if b == b'=' {
                pad_count += 1;
                buf[i] = 0;
            } else if pad_count > 0 {
                return Err(LocalServerError::InvalidPackFiles);
            } else {
                buf[i] = match b {
                    b'A'..=b'Z' => b - b'A',
                    b'a'..=b'z' => b - b'a' + 26,
                    b'0'..=b'9' => b - b'0' + 52,
                    b'+' => 62,
                    b'/' => 63,
                    _ => return Err(LocalServerError::InvalidPackFiles),
                };
            }
        }
        if pad_count > 2 {
            return Err(LocalServerError::InvalidPackFiles);
        }
        let triple = ((buf[0] as u32) << 18)
            | ((buf[1] as u32) << 12)
            | ((buf[2] as u32) << 6)
            | (buf[3] as u32);
        out.push((triple >> 16) as u8);
        if pad_count < 2 {
            out.push((triple >> 8) as u8);
        }
        if pad_count < 1 {
            out.push(triple as u8);
        }
    }
    Ok(out)
}

pub fn validate_pack_files(files: &BTreeMap<String, String>) -> Result<(), LocalServerError> {
    if files.len() > MAX_PACK_ENTRIES {
        return Err(LocalServerError::InvalidPackFiles);
    }
    let mut total_decoded_bytes: usize = 0;
    for (path, b64) in files {
        if !is_safe_pack_path(path) {
            return Err(LocalServerError::InvalidPackFiles);
        }
        let decoded = decode_base64(b64)?;
        total_decoded_bytes = total_decoded_bytes
            .checked_add(decoded.len())
            .ok_or(LocalServerError::InvalidPackFiles)?;
        if total_decoded_bytes > MAX_PACK_BYTES {
            return Err(LocalServerError::InvalidPackFiles);
        }
    }
    Ok(())
}

fn seat_for(participants: &[String; 2], identity: &str) -> Result<u8, LocalServerError> {
    participants
        .iter()
        .position(|participant| participant == identity)
        .map(|seat| seat as u8)
        .ok_or(LocalServerError::RoomForbidden)
}

fn room_status(room: &LocalRoom) -> LocalRoomStatus {
    if room.session.snapshot().phase == Phase::MatchEnd {
        LocalRoomStatus::Finished
    } else if room
        .connection_counts
        .iter()
        .all(|connection_count| *connection_count > 0)
    {
        LocalRoomStatus::Active
    } else {
        LocalRoomStatus::Waiting
    }
}

fn status_text(status: LocalRoomStatus) -> &'static str {
    match status {
        LocalRoomStatus::Waiting => "waiting",
        LocalRoomStatus::Active => "active",
        LocalRoomStatus::Finished => "finished",
    }
}

#[cfg(test)]
mod tests {
    use super::super::local::{LocalServerConfig, LocalServerError};
    use std::net::SocketAddr;
    use std::time::{Duration, Instant};

    #[test]
    fn local_config_defaults_to_loopback_and_accepts_ephemeral_port() {
        let default = LocalServerConfig::default();
        assert_eq!(default.bind_addr, "127.0.0.1:8787".parse().unwrap());
        assert!(LocalServerConfig {
            bind_addr: "127.0.0.1:0".parse().unwrap(),
            ..default
        }
        .validate()
        .is_ok());
    }

    #[test]
    fn local_config_rejects_non_loopback_and_zero_capacity() {
        for bind_addr in [
            "0.0.0.0:8787".parse::<SocketAddr>().unwrap(),
            "192.168.1.10:8787".parse().unwrap(),
            "[2001:db8::1]:8787".parse().unwrap(),
        ] {
            assert!(matches!(
                (LocalServerConfig {
                    bind_addr,
                    ..Default::default()
                })
                .validate(),
                Err(LocalServerError::NonLoopbackBind(_))
            ));
        }
        assert!(matches!(
            (LocalServerConfig {
                max_rooms: 0,
                ..Default::default()
            })
            .validate(),
            Err(LocalServerError::InvalidRoomCapacity)
        ));
    }

    fn reference_plugin() -> engine_core::ValidatedPlugin {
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
        engine_core::PluginData::from_json_files(manifest, &unit_refs, &traits, &abilities)
            .expect("reference plugin is valid")
    }

    #[test]
    fn room_registry_assigns_fixed_seats_and_hides_rooms_from_strangers() {
        let state = super::super::local::LocalServerState::new(
            reference_plugin(),
            LocalServerConfig::default(),
        )
        .expect("config is valid");
        let created = state
            .create_room("alice", "bob")
            .expect("room should be created");

        assert_ne!(created.room_id, "alice");
        assert_ne!(created.room_id, "bob");
        assert_eq!(created.player_id, 0);
        assert_eq!(
            state.room_view("bob", &created.room_id).unwrap().player_id,
            1
        );
        assert!(matches!(
            state.room_view("mallory", &created.room_id),
            Err(LocalServerError::RoomForbidden)
        ));
    }

    #[test]
    fn room_registry_rejects_duplicates_and_enforces_capacity() {
        let config = LocalServerConfig {
            max_rooms: 1,
            ..Default::default()
        };
        let state = super::super::local::LocalServerState::new(reference_plugin(), config)
            .expect("config is valid");
        state
            .create_room("alice", "bob")
            .expect("first room should be created");
        assert!(matches!(
            state.create_room("alice", "alice"),
            Err(LocalServerError::InvalidParticipants)
        ));
        assert!(matches!(
            state.create_room("carol", "dave"),
            Err(LocalServerError::RoomCapacity)
        ));
    }

    #[test]
    fn local_room_lifecycle_requires_a_positive_idle_timeout() {
        let default = LocalServerConfig::default();
        assert_eq!(default.room_idle_timeout, Duration::from_secs(30 * 60));
        assert!(LocalServerConfig {
            room_idle_timeout: Duration::from_secs(5),
            ..default.clone()
        }
        .validate()
        .is_ok());
        assert!(matches!(
            (LocalServerConfig {
                room_idle_timeout: Duration::ZERO,
                ..default
            })
            .validate(),
            Err(LocalServerError::InvalidRoomIdleTimeout)
        ));
    }

    #[test]
    fn local_room_lifecycle_expires_idle_rooms_but_keeps_connected_rooms() {
        let config = LocalServerConfig {
            room_idle_timeout: Duration::from_secs(30),
            ..Default::default()
        };
        let state = super::super::local::LocalServerState::new(reference_plugin(), config)
            .expect("config is valid");
        let idle_room = state
            .create_room("alice", "bob")
            .expect("idle room should be created");
        let connected_room = state
            .create_room("carol", "dave")
            .expect("connected room should be created");
        let connected = state
            .room_for("carol", &connected_room.room_id)
            .expect("connected room should exist");
        connected
            .lock()
            .expect("room lock is not poisoned")
            .connection_counts[0] = 1;

        let after_timeout = Instant::now() + Duration::from_secs(31);
        assert_eq!(state.cleanup_expired_rooms_at(after_timeout), 1);
        assert!(matches!(
            state.room_view("alice", &idle_room.room_id),
            Err(LocalServerError::RoomNotFound)
        ));
        assert!(state.room_view("carol", &connected_room.room_id).is_ok());
    }
}
