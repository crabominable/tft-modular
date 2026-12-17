use std::time::Duration;

use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::response::Response;
use engine_core::{engine_version, replay::REPLAY_API_VERSION};
use multiplayer_protocol::{
    decode_public_client, encode_public_server, project_public_events, ParticipantRole,
    PublicClientMessage, PublicMatchSnapshot, PublicServerMessage, ServerMessage, MAX_FRAME_BYTES,
    PUBLIC_PROTOCOL_VERSION,
};
use sha2::Digest;
use sqlx::{PgPool, Row};
use tokio::time::{timeout, Instant};
use uuid::Uuid;

use super::{
    can_accept_connection, LiveUpdate, PublicApiError, PublicMatchRuntime, PublicServerState,
    PLAYER_RECONNECT_WINDOW_SECONDS, SPECTATOR_RECONNECT_WINDOW_SECONDS,
};

const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(5);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) async fn upgrade(
    ws: WebSocketUpgrade,
    Path(match_id): Path<Uuid>,
    State(state): State<PublicServerState>,
) -> Response {
    ws.max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| run_socket(state, match_id, socket))
}

#[derive(Clone)]
struct TicketIdentity {
    account_id: Uuid,
    role: ParticipantRole,
}

async fn run_socket(state: PublicServerState, match_id: Uuid, mut socket: WebSocket) {
    let first = match timeout(FIRST_FRAME_TIMEOUT, receive_client(&mut socket)).await {
        Ok(Ok(Some(PublicClientMessage::Authenticate { ticket }))) => ticket,
        _ => {
            let _ = send_error(
                &mut socket,
                "ticket_required",
                "first websocket message must authenticate the connection",
                false,
            )
            .await;
            return;
        }
    };
    let connection_id = Uuid::new_v4();
    let identity = match consume_ticket(&state.pool, match_id, &first, connection_id).await {
        Ok(identity) => identity,
        Err(_) => {
            let _ = send_error(
                &mut socket,
                "ticket_rejected",
                "websocket ticket is invalid, expired, or already used",
                false,
            )
            .await;
            return;
        }
    };
    let Some(runtime) = state.matches.read().await.get(&match_id).cloned() else {
        mark_disconnected(&state, match_id, identity.account_id, connection_id).await;
        let _ = send_error(
            &mut socket,
            "match_unavailable",
            "match state is unavailable",
            true,
        )
        .await;
        return;
    };

    let mut player_updates = runtime.players.subscribe();
    let mut spectator_updates = runtime.spectators.subscribe();
    let hello = match timeout(FIRST_FRAME_TIMEOUT, receive_client(&mut socket)).await {
        Ok(Ok(Some(PublicClientMessage::Hello {
            protocol_version,
            engine_version: client_engine,
            api_version: client_api,
            mod_hash,
        }))) => (protocol_version, client_engine, client_api, mod_hash),
        _ => {
            let _ = send_error(
                &mut socket,
                "hello_required",
                "a compatible protocol hello is required",
                false,
            )
            .await;
            mark_disconnected(&state, match_id, identity.account_id, connection_id).await;
            return;
        }
    };
    let (protocol_version, client_engine, client_api, client_hash) = hello;
    let (server_seq, current_snapshot, expected_hash, profile_metadata) = {
        let session = runtime.session.lock().await;
        (
            session.server_seq(),
            session.snapshot(),
            session.mod_hash().to_owned(),
            session
                .profile_metadata()
                .map(|(profile_id, profile_digest)| {
                    (profile_id.to_owned(), profile_digest.to_owned())
                }),
        )
    };
    if protocol_version != PUBLIC_PROTOCOL_VERSION
        || client_engine != engine_version()
        || client_api != REPLAY_API_VERSION
        || client_hash != expected_hash
    {
        let _ = send_error(
            &mut socket,
            "incompatible_hello",
            "client build does not match the public server",
            false,
        )
        .await;
        mark_disconnected(&state, match_id, identity.account_id, connection_id).await;
        return;
    }

    if send_public(
        &mut socket,
        PublicServerMessage::HelloAccepted {
            protocol_version: PUBLIC_PROTOCOL_VERSION,
            match_id: match_id.to_string(),
            role: identity.role.clone(),
            server_seq,
            mod_hash: expected_hash,
            engine_version: engine_version().to_owned(),
            api_version: REPLAY_API_VERSION.to_owned(),
            rule_profile_id: profile_metadata
                .as_ref()
                .map(|(profile_id, _)| profile_id.clone()),
            rule_profile_digest: profile_metadata
                .as_ref()
                .map(|(_, profile_digest)| profile_digest.clone()),
        },
    )
    .await
    .is_err()
    {
        mark_disconnected(&state, match_id, identity.account_id, connection_id).await;
        return;
    }
    if let Some(snapshot) = initial_snapshot(
        &runtime,
        match_id,
        &identity.role,
        &current_snapshot,
        server_seq,
    )
    .await
    {
        if send_public(&mut socket, snapshot).await.is_err() {
            mark_disconnected(&state, match_id, identity.account_id, connection_id).await;
            return;
        }
    }

    let player_id = identity.role.player_id();
    let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await;
    let mut heartbeat_sequence = 0_u64;
    let mut pending_heartbeat: Option<(Vec<u8>, Instant)> = None;
    loop {
        tokio::select! {
            inbound = socket.recv() => {
                let Some(Ok(frame)) = inbound else { break };
                match frame {
                    WsMessage::Text(text) => {
                        let message = match decode_public_client(text.as_bytes()) {
                            Ok(message) => message,
                            Err(_) => {
                                let _ = send_error(&mut socket, "protocol_error", "message does not follow the public protocol", false).await;
                                break;
                            }
                        };
                        if process_message(
                            &state,
                            &runtime,
                            match_id,
                            &identity,
                            message,
                            &mut socket,
                        ).await {
                            break;
                        }
                    }
                    WsMessage::Ping(payload) => {
                        if socket.send(WsMessage::Pong(payload)).await.is_err() { break; }
                    }
                    WsMessage::Pong(payload) => {
                        let acknowledged = pending_heartbeat
                            .as_ref()
                            .is_some_and(|(expected, _)| expected.as_slice() == payload.as_ref());
                        if acknowledged {
                            pending_heartbeat = None;
                            if player_id.is_some()
                                && !record_player_heartbeat(
                                    &state,
                                    match_id,
                                    identity.account_id,
                                    connection_id,
                                )
                                .await
                            {
                                // A failed heartbeat write closes the socket. If the
                                // disconnect write also fails, recovery uses the older
                                // persisted timestamp and can only shorten the grace window.
                                break;
                            }
                        }
                    }
                    WsMessage::Close(_) | WsMessage::Binary(_) => break,
                }
            }
            update = player_updates.recv(), if player_id.is_some() => {
                match update {
                    Ok(update) => {
                        if let Some(projected) = project_live_update(
                            update,
                            &identity.role,
                            identity.account_id,
                            &runtime,
                        ).await {
                            if send_public(&mut socket, projected).await.is_err() { break; }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = send_error(&mut socket, "server_overloaded", "live updates were skipped; resync is required", true).await;
                        let (seq, snapshot) = {
                            let session = runtime.session.lock().await;
                            (session.server_seq(), session.snapshot())
                        };
                        if let Some(message) = project_snapshot(&identity.role, match_id, seq, snapshot) {
                            if send_public(&mut socket, message).await.is_err() { break; }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            update = spectator_updates.recv(), if player_id.is_none() => {
                match update {
                    Ok(update) => {
                        if let Some(message) = project_delayed(&identity.role, match_id, update) {
                            if send_public(&mut socket, message).await.is_err() { break; }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = send_error(&mut socket, "server_overloaded", "spectator updates were skipped; resync is required", true).await;
                        let current = {
                            let session = runtime.session.lock().await;
                            session.snapshot()
                        };
                        if let Some(message) = delayed_resync(&runtime, &identity.role, match_id, &current).await {
                            if send_public(&mut socket, message).await.is_err() { break; }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = heartbeat.tick() => {
                if let Some((_, sent_at)) = pending_heartbeat.as_ref() {
                    if sent_at.elapsed() >= HEARTBEAT_TIMEOUT {
                        break;
                    }
                    continue;
                }
                heartbeat_sequence = heartbeat_sequence.wrapping_add(1);
                let challenge = heartbeat_sequence.to_be_bytes().to_vec();
                if socket.send(WsMessage::Ping(challenge.clone().into())).await.is_err() {
                    break;
                }
                pending_heartbeat = Some((challenge, Instant::now()));
            }
        }
    }
    mark_disconnected(&state, match_id, identity.account_id, connection_id).await;
}

async fn initial_snapshot(
    runtime: &PublicMatchRuntime,
    match_id: Uuid,
    role: &ParticipantRole,
    current_snapshot: &engine_core::MatchSnapshot,
    current_seq: u64,
) -> Option<PublicServerMessage> {
    if role.player_id().is_some() {
        return project_snapshot(role, match_id, current_seq, current_snapshot.clone());
    }
    delayed_resync(runtime, role, match_id, current_snapshot).await
}

async fn delayed_resync(
    runtime: &PublicMatchRuntime,
    role: &ParticipantRole,
    match_id: Uuid,
    current_snapshot: &engine_core::MatchSnapshot,
) -> Option<PublicServerMessage> {
    let delayed = runtime.delayed.read().await.clone();
    let release = delayed.available
        && (delayed.snapshot.round < current_snapshot.round
            || current_snapshot.phase == engine_core::Phase::MatchEnd);
    if !release {
        return None;
    }
    let ParticipantRole::Spectator { spectator_id } = role else {
        return None;
    };
    let snapshot = PublicMatchSnapshot::for_spectator(&delayed.snapshot, *spectator_id).ok()?;
    Some(PublicServerMessage::ResyncSnapshot {
        match_id: match_id.to_string(),
        server_seq: delayed.server_seq,
        snapshot,
    })
}

fn project_snapshot(
    role: &ParticipantRole,
    match_id: Uuid,
    server_seq: u64,
    snapshot: engine_core::MatchSnapshot,
) -> Option<PublicServerMessage> {
    let snapshot = match role {
        ParticipantRole::Player { player_id } => {
            PublicMatchSnapshot::for_player(&snapshot, *player_id).ok()?
        }
        ParticipantRole::Spectator { spectator_id } => {
            PublicMatchSnapshot::for_spectator(&snapshot, *spectator_id).ok()?
        }
    };
    Some(PublicServerMessage::ResyncSnapshot {
        match_id: match_id.to_string(),
        server_seq,
        snapshot,
    })
}

async fn project_live_update(
    update: LiveUpdate,
    role: &ParticipantRole,
    recipient: Uuid,
    runtime: &PublicMatchRuntime,
) -> Option<PublicServerMessage> {
    match update.message {
        ServerMessage::MatchUpdate {
            match_id,
            server_seq,
            accepted_command_id,
            events,
            state_hash: _,
            snapshot,
        } => {
            let role_id = role.player_id()?;
            let snapshot = PublicMatchSnapshot::for_player(&snapshot, role_id).ok()?;
            let state_hash = snapshot.snapshot().state_hash.to_string();
            let events = project_public_events(&events, role);
            Some(PublicServerMessage::MatchUpdate {
                match_id,
                server_seq,
                accepted_command_id: if update.sender_account_id == Some(recipient) {
                    accepted_command_id
                } else {
                    None
                },
                events,
                state_hash,
                snapshot,
            })
        }
        ServerMessage::ResyncSnapshot {
            match_id,
            server_seq,
            snapshot,
        } => {
            let snapshot = match role {
                ParticipantRole::Player { player_id } => {
                    PublicMatchSnapshot::for_player(&snapshot, *player_id).ok()?
                }
                ParticipantRole::Spectator { spectator_id } => {
                    PublicMatchSnapshot::for_spectator(&snapshot, *spectator_id).ok()?
                }
            };
            Some(PublicServerMessage::ResyncSnapshot {
                match_id,
                server_seq,
                snapshot,
            })
        }
        ServerMessage::Error {
            code,
            message,
            retryable,
        } => Some(PublicServerMessage::Error {
            code,
            message,
            retryable,
        }),
        ServerMessage::MatchEnded {
            match_id,
            server_seq,
            winner_player,
            state_hash: _,
        } => {
            let final_snapshot = runtime.session.lock().await.snapshot().clone();
            let projected = match role {
                ParticipantRole::Player { player_id } => {
                    PublicMatchSnapshot::for_player(&final_snapshot, *player_id).ok()?
                }
                ParticipantRole::Spectator { spectator_id } => {
                    PublicMatchSnapshot::for_spectator(&final_snapshot, *spectator_id).ok()?
                }
            };
            Some(PublicServerMessage::MatchEnded {
                match_id,
                server_seq,
                winner_player,
                state_hash: projected.snapshot().state_hash.to_string(),
            })
        }
        ServerMessage::HelloAccepted { .. } => None,
    }
}

fn project_delayed(
    role: &ParticipantRole,
    match_id: Uuid,
    update: super::DelayedUpdate,
) -> Option<PublicServerMessage> {
    let ParticipantRole::Spectator { spectator_id } = role else {
        return None;
    };
    let snapshot = PublicMatchSnapshot::for_spectator(&update.snapshot, *spectator_id).ok()?;
    Some(PublicServerMessage::ResyncSnapshot {
        match_id: match_id.to_string(),
        server_seq: update.server_seq,
        snapshot,
    })
}

async fn process_message(
    state: &PublicServerState,
    runtime: &PublicMatchRuntime,
    match_id: Uuid,
    identity: &TicketIdentity,
    message: PublicClientMessage,
    socket: &mut WebSocket,
) -> bool {
    match message {
        PublicClientMessage::Authenticate { .. } => {
            let _ = send_error(
                socket,
                "already_authenticated",
                "the connection ticket was already consumed",
                false,
            )
            .await;
            true
        }
        PublicClientMessage::Hello { .. } => {
            let _ = send_error(
                socket,
                "hello_already_completed",
                "protocol hello was already completed",
                false,
            )
            .await;
            true
        }
        PublicClientMessage::Command {
            match_id: requested,
            command_id,
            expected_server_seq,
            command,
        } => {
            let Some(player_id) = identity.role.player_id() else {
                let _ = send_error(
                    socket,
                    "spectator_read_only",
                    "spectators cannot issue game commands",
                    false,
                )
                .await;
                return false;
            };
            if requested != match_id.to_string() {
                let _ = send_error(
                    socket,
                    "match_mismatch",
                    "command match does not match this connection",
                    false,
                )
                .await;
                return false;
            }
            match state
                .apply_public_command(
                    match_id,
                    runtime,
                    identity.account_id,
                    player_id,
                    &command_id,
                    expected_server_seq,
                    command,
                )
                .await
            {
                Ok(messages) => {
                    for message in messages {
                        let update = LiveUpdate {
                            message,
                            sender_account_id: Some(identity.account_id),
                        };
                        if let Some(projected) = project_live_update(
                            update,
                            &identity.role,
                            identity.account_id,
                            runtime,
                        )
                        .await
                        {
                            if send_public(socket, projected).await.is_err() {
                                return true;
                            }
                        }
                    }
                }
                Err(PublicApiError::Conflict) => {
                    let _ = send_error(
                        socket,
                        "conflict",
                        "match state changed; resync before retrying",
                        true,
                    )
                    .await;
                }
                Err(PublicApiError::Unavailable) => {
                    let _ = send_error(
                        socket,
                        "unavailable",
                        "command persistence is temporarily unavailable",
                        true,
                    )
                    .await;
                    return true;
                }
                Err(_) => {
                    let _ = send_error(socket, "internal", "command could not be processed", true)
                        .await;
                }
            }
            false
        }
        PublicClientMessage::Resync {
            match_id: requested,
            after_server_seq,
        } => {
            if requested != match_id.to_string() {
                let _ = send_error(
                    socket,
                    "match_mismatch",
                    "resync match does not match this connection",
                    false,
                )
                .await;
                return false;
            }
            if identity.role.player_id().is_some() {
                let session = runtime.session.lock().await;
                if let Some(ServerMessage::ResyncSnapshot {
                    server_seq,
                    snapshot,
                    ..
                }) = session.resync(after_server_seq)
                {
                    if let Some(message) =
                        project_snapshot(&identity.role, match_id, server_seq, snapshot)
                    {
                        if send_public(socket, message).await.is_err() {
                            return true;
                        }
                    }
                }
            } else {
                let session = runtime.session.lock().await;
                let current_snapshot = session.snapshot();
                drop(session);
                if let Some(message) =
                    delayed_resync(runtime, &identity.role, match_id, &current_snapshot).await
                {
                    if send_public(socket, message).await.is_err() {
                        return true;
                    }
                } else {
                    let _ = send_error(
                        socket,
                        "spectator_delay_pending",
                        "the delayed public snapshot is not available yet",
                        true,
                    )
                    .await;
                }
            }
            false
        }
        PublicClientMessage::Ack {
            match_id: requested,
            ..
        } => {
            if requested != match_id.to_string() {
                let _ = send_error(
                    socket,
                    "match_mismatch",
                    "ack match does not match this connection",
                    false,
                )
                .await;
            }
            false
        }
        PublicClientMessage::Leave {
            match_id: requested,
        } => requested == match_id.to_string(),
    }
}

async fn consume_ticket(
    pool: &PgPool,
    match_id: Uuid,
    ticket: &str,
    connection_id: Uuid,
) -> Result<TicketIdentity, PublicApiError> {
    let token_hash = sha2::Sha256::digest(ticket.as_bytes()).to_vec();
    let mut transaction = pool
        .begin()
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
    let status = sqlx::query_scalar::<_, String>(
        "SELECT status FROM abu_matches WHERE match_id = $1 FOR UPDATE",
    )
    .bind(match_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    .ok_or(PublicApiError::NotFound)?;
    if status != "active" {
        return Err(PublicApiError::Conflict);
    }

    let row = sqlx::query(
        "SELECT account_id, role, slot_id FROM abu_ws_tickets \
         WHERE token_hash = $1 AND match_id = $2 AND consumed_at IS NULL \
           AND expires_at > clock_timestamp() FOR UPDATE",
    )
    .bind(token_hash)
    .bind(match_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    .ok_or(PublicApiError::Unauthorized)?;
    let account_id: Uuid = row
        .try_get("account_id")
        .map_err(|_| PublicApiError::Unavailable)?;
    let role_text: String = row
        .try_get("role")
        .map_err(|_| PublicApiError::Unavailable)?;
    let slot_id: i16 = row
        .try_get("slot_id")
        .map_err(|_| PublicApiError::Unavailable)?;
    let participant = sqlx::query(
        "SELECT connected, \
         CASE WHEN reconnect_deadline IS NULL THEN NULL \
              ELSE floor(EXTRACT(EPOCH FROM reconnect_deadline) * 1000000)::BIGINT END \
              AS reconnect_deadline_us, \
         floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::BIGINT AS now_us \
         FROM abu_match_participants \
         WHERE match_id = $1 AND account_id = $2 AND role = $3 AND slot_id = $4 \
         FOR UPDATE",
    )
    .bind(match_id)
    .bind(account_id)
    .bind(&role_text)
    .bind(slot_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    .ok_or(PublicApiError::Forbidden)?;
    let was_connected: bool = participant
        .try_get("connected")
        .map_err(|_| PublicApiError::Unavailable)?;
    let reconnect_deadline_us: Option<i64> = participant
        .try_get("reconnect_deadline_us")
        .map_err(|_| PublicApiError::Unavailable)?;
    let now_us: i64 = participant
        .try_get("now_us")
        .map_err(|_| PublicApiError::Unavailable)?;
    if !can_accept_connection(&role_text, was_connected, reconnect_deadline_us, now_us) {
        return Err(PublicApiError::Conflict);
    }
    let role = match role_text.as_str() {
        "player" => ParticipantRole::Player {
            player_id: u8::try_from(slot_id).map_err(|_| PublicApiError::Forbidden)?,
        },
        "spectator" => ParticipantRole::Spectator {
            spectator_id: u8::try_from(slot_id).map_err(|_| PublicApiError::Forbidden)?,
        },
        _ => return Err(PublicApiError::Forbidden),
    };
    role.validate().map_err(|_| PublicApiError::Forbidden)?;

    let ticket_consumed = sqlx::query(
        "UPDATE abu_ws_tickets SET consumed_at = clock_timestamp() \
         WHERE token_hash = $1 AND match_id = $2 AND consumed_at IS NULL \
           AND expires_at > clock_timestamp()",
    )
    .bind(sha2::Sha256::digest(ticket.as_bytes()).to_vec())
    .bind(match_id)
    .execute(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    .rows_affected()
        == 1;
    if !ticket_consumed {
        return Err(PublicApiError::Unauthorized);
    }

    let connected = sqlx::query(
        "UPDATE abu_match_participants SET connected = TRUE, connection_id = $5, \
         last_seen_at = CASE WHEN $3 = 'player' THEN clock_timestamp() ELSE NULL END, \
         reconnect_deadline = NULL \
         WHERE match_id = $1 AND account_id = $2 AND role = $3 AND slot_id = $4 \
           AND connected = FALSE \
           AND (reconnect_deadline IS NULL \
                OR reconnect_deadline > clock_timestamp())",
    )
    .bind(match_id)
    .bind(account_id)
    .bind(&role_text)
    .bind(slot_id)
    .bind(connection_id)
    .execute(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    .rows_affected()
        == 1;
    if !connected {
        return Err(PublicApiError::Conflict);
    }
    transaction
        .commit()
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
    Ok(TicketIdentity { account_id, role })
}

async fn record_player_heartbeat(
    state: &PublicServerState,
    match_id: Uuid,
    account_id: Uuid,
    connection_id: Uuid,
) -> bool {
    sqlx::query(
        "UPDATE abu_match_participants SET last_seen_at = clock_timestamp() \
         WHERE match_id = $1 AND account_id = $2 AND role = 'player' \
           AND connected = TRUE AND connection_id = $3",
    )
    .bind(match_id)
    .bind(account_id)
    .bind(connection_id)
    .execute(&state.pool)
    .await
    .is_ok_and(|result| result.rows_affected() == 1)
}

async fn mark_disconnected(
    state: &PublicServerState,
    match_id: Uuid,
    account_id: Uuid,
    connection_id: Uuid,
) {
    let _ = sqlx::query(
        "UPDATE abu_match_participants SET connected = FALSE, connection_id = NULL, \
         last_seen_at = NULL, \
         reconnect_deadline = CASE WHEN role = 'player' \
              THEN clock_timestamp() + ($4::double precision * interval '1 second') \
              WHEN role = 'spectator' \
              THEN clock_timestamp() + ($5::double precision * interval '1 second') \
              ELSE NULL END \
         WHERE match_id = $1 AND account_id = $2 AND connection_id = $3",
    )
    .bind(match_id)
    .bind(account_id)
    .bind(connection_id)
    .bind(PLAYER_RECONNECT_WINDOW_SECONDS)
    .bind(SPECTATOR_RECONNECT_WINDOW_SECONDS)
    .execute(&state.pool)
    .await;
}

#[cfg(test)]
pub(super) async fn consume_ticket_for_test(
    pool: &PgPool,
    match_id: Uuid,
    ticket: &str,
    connection_id: Uuid,
) -> Result<(), PublicApiError> {
    consume_ticket(pool, match_id, ticket, connection_id)
        .await
        .map(|_| ())
}

#[cfg(test)]
pub(super) async fn mark_disconnected_for_test(
    state: &PublicServerState,
    match_id: Uuid,
    account_id: Uuid,
    connection_id: Uuid,
) {
    mark_disconnected(state, match_id, account_id, connection_id).await;
}

async fn receive_client(socket: &mut WebSocket) -> Result<Option<PublicClientMessage>, ()> {
    let Some(frame) = socket.recv().await else {
        return Ok(None);
    };
    let frame = frame.map_err(|_| ())?;
    let WsMessage::Text(text) = frame else {
        return Err(());
    };
    decode_public_client(text.as_bytes())
        .map(Some)
        .map_err(|_| ())
}

async fn send_public(socket: &mut WebSocket, message: PublicServerMessage) -> Result<(), ()> {
    let bytes = encode_public_server(&message).map_err(|_| ())?;
    let text = String::from_utf8(bytes).map_err(|_| ())?;
    socket
        .send(WsMessage::Text(text.into()))
        .await
        .map_err(|_| ())
}

async fn send_error(
    socket: &mut WebSocket,
    code: &'static str,
    message: &'static str,
    retryable: bool,
) -> Result<(), ()> {
    send_public(
        socket,
        PublicServerMessage::Error {
            code: code.to_owned(),
            message: message.to_owned(),
            retryable,
        },
    )
    .await
}
