use std::net::IpAddr;

use axum::extract::{Extension, Path, State};
use axum::http::{header, HeaderValue};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use engine_core::{engine_version, replay::REPLAY_API_VERSION, MatchSnapshot, EIGHT_PLAYER_SEATS};
use serde::Serialize;
use sha2::Digest;
use sqlx::Row;
use uuid::Uuid;

use super::checkpoint::AuthoritativeCheckpoint;
use super::{
    can_accept_connection, ProxyClientIp, PublicApiError, PublicAuthoritativeMatch,
    PublicMatchRuntime, PublicServerState,
};

#[derive(Clone, Copy)]
struct AccountContext {
    account_id: Uuid,
}

pub(super) fn router(state: PublicServerState) -> Router {
    let authenticated = Router::new()
        .route(
            "/v1/queue",
            get(queue_status).post(join_queue).delete(leave_queue),
        )
        .route("/v1/matches/{match_id}/ticket", post(issue_player_ticket))
        .route("/v1/matches/{match_id}/result", get(match_result))
        .route(
            "/v1/matches/{match_id}/spectators/ticket",
            post(issue_spectator_ticket),
        )
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_bearer,
        ))
        .with_state(state.clone());

    let websocket = Router::new()
        .route("/v1/matches/{match_id}/ws", get(super::ws::upgrade))
        .with_state(state);

    authenticated.merge(websocket)
}

async fn require_bearer(
    State(state): State<PublicServerState>,
    mut request: axum::http::Request<axum::body::Body>,
    next: axum::middleware::Next,
) -> Response {
    let Some(value) = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    else {
        return PublicApiError::Unauthorized.into_response();
    };
    let identity = match state.validator.validate_bearer_header(value).await {
        Ok(identity) => identity,
        Err(_) => return PublicApiError::Unauthorized.into_response(),
    };
    let account_id = match state.account_id(&identity).await {
        Ok(account_id) => account_id,
        Err(error) => return error.into_response(),
    };
    let api_requests = sqlx::query_scalar::<_, i64>(
        "INSERT INTO abu_api_rate_windows (account_id, action, window_started_at, requests) \
         VALUES ($1, 'api', date_trunc('minute', now()), 1) \
         ON CONFLICT (account_id, action, window_started_at) \
         DO UPDATE SET requests = abu_api_rate_windows.requests + 1 \
         RETURNING requests",
    )
    .bind(account_id)
    .fetch_one(&state.pool)
    .await;
    match api_requests {
        Ok(requests) if requests <= 120 => {}
        Ok(_) => return PublicApiError::RateLimited.into_response(),
        Err(_) => return PublicApiError::Unavailable.into_response(),
    }
    request
        .extensions_mut()
        .insert(AccountContext { account_id });
    next.run(request).await
}

#[derive(Serialize)]
struct QueueStatusBody {
    status: &'static str,
    match_id: Option<Uuid>,
    player_id: Option<i16>,
    position: Option<i64>,
}

async fn queue_status(
    State(state): State<PublicServerState>,
    Extension(account): Extension<AccountContext>,
) -> Result<Json<QueueStatusBody>, PublicApiError> {
    if let Some(row) = sqlx::query(
        "SELECT m.match_id, p.slot_id \
         FROM abu_match_participants p \
         JOIN abu_matches m USING (match_id) \
         WHERE p.account_id = $1 AND p.role = 'player' AND m.status = 'active' \
         LIMIT 1",
    )
    .bind(account.account_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    {
        return Ok(Json(QueueStatusBody {
            status: "matched",
            match_id: row
                .try_get("match_id")
                .map_err(|_| PublicApiError::Unavailable)?,
            player_id: row
                .try_get("slot_id")
                .map_err(|_| PublicApiError::Unavailable)?,
            position: None,
        }));
    }

    let is_queued = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM abu_matchmaking_queue WHERE account_id = $1)",
    )
    .bind(account.account_id)
    .fetch_one(&state.pool)
    .await
    .map_err(|_| PublicApiError::Unavailable)?;
    let position = if is_queued {
        Some(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) + 1 FROM abu_matchmaking_queue q \
                 WHERE q.region = 'global' \
                   AND q.queued_at >= now() - interval '15 minutes' \
                   AND (q.queued_at, q.account_id) < ( \
                     SELECT mine.queued_at, mine.account_id \
                     FROM abu_matchmaking_queue mine WHERE mine.account_id = $1 \
                 )",
            )
            .bind(account.account_id)
            .fetch_one(&state.pool)
            .await
            .map_err(|_| PublicApiError::Unavailable)?,
        )
    } else {
        None
    };
    Ok(Json(QueueStatusBody {
        status: if position.is_some() { "queued" } else { "idle" },
        match_id: None,
        player_id: None,
        position,
    }))
}

async fn join_queue(
    State(state): State<PublicServerState>,
    Extension(account): Extension<AccountContext>,
    Extension(client_ip): Extension<ProxyClientIp>,
) -> Result<Json<QueueStatusBody>, PublicApiError> {
    reserve_rate_slots(&state, account.account_id, client_ip.0, "queue", 12, 30).await?;
    let mut transaction = state
        .pool
        .begin()
        .await
        .map_err(|_| PublicApiError::Unavailable)?;

    // Serialize queue changes for one account and prevent a connected match
    // participant from entering a second public match.
    sqlx::query("SELECT account_id FROM abu_accounts WHERE account_id = $1 FOR UPDATE")
        .bind(account.account_id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|_| PublicApiError::Unavailable)?
        .ok_or(PublicApiError::Unauthorized)?;
    if let Some(row) = sqlx::query(
        "SELECT m.match_id, p.slot_id FROM abu_match_participants p \
         JOIN abu_matches m USING (match_id) \
         WHERE p.account_id = $1 AND p.role = 'player' AND m.status = 'active' LIMIT 1",
    )
    .bind(account.account_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    {
        transaction
            .commit()
            .await
            .map_err(|_| PublicApiError::Unavailable)?;
        return Ok(Json(QueueStatusBody {
            status: "matched",
            match_id: row
                .try_get("match_id")
                .map_err(|_| PublicApiError::Unavailable)?,
            player_id: row
                .try_get("slot_id")
                .map_err(|_| PublicApiError::Unavailable)?,
            position: None,
        }));
    }

    sqlx::query(
        "INSERT INTO abu_matchmaking_queue (account_id, region) VALUES ($1, 'global') \
         ON CONFLICT (account_id) DO UPDATE \
         SET queued_at = CASE WHEN abu_matchmaking_queue.queued_at < now() - interval '15 minutes' \
                              THEN now() ELSE abu_matchmaking_queue.queued_at END",
    )
    .bind(account.account_id)
    .execute(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?;

    let queued_accounts = sqlx::query_scalar::<_, Uuid>(
        "SELECT account_id FROM abu_matchmaking_queue \
         WHERE region = 'global' AND queued_at >= now() - interval '15 minutes' \
         ORDER BY queued_at, account_id \
         FOR UPDATE SKIP LOCKED LIMIT 8",
    )
    .fetch_all(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?;
    if queued_accounts.len() < EIGHT_PLAYER_SEATS {
        transaction
            .commit()
            .await
            .map_err(|_| PublicApiError::Unavailable)?;
        return queue_status(State(state), Extension(account)).await;
    }

    let accounts: [Uuid; EIGHT_PLAYER_SEATS] = queued_accounts
        .try_into()
        .map_err(|_| PublicApiError::Internal)?;
    let match_id = Uuid::new_v4();
    let seed = u64::from_le_bytes(
        match_id.as_bytes()[..8]
            .try_into()
            .map_err(|_| PublicApiError::Internal)?,
    );
    let participant_ids: [String; EIGHT_PLAYER_SEATS] =
        std::array::from_fn(|slot| accounts[slot].to_string());
    let session = PublicAuthoritativeMatch::new_profiled_eight_player(
        match_id.to_string(),
        state.plugin.clone(),
        seed,
        participant_ids,
    )
    .map_err(|_| PublicApiError::Internal)?;
    let snapshot = session.snapshot();
    let spectator_snapshot = spectator_safe_snapshot(&snapshot)?;
    let replay = serde_json::to_value(session.replay()).map_err(|_| PublicApiError::Internal)?;
    let snapshot_json = serde_json::to_value(&snapshot).map_err(|_| PublicApiError::Internal)?;
    let spectator_json =
        serde_json::to_value(spectator_snapshot.clone()).map_err(|_| PublicApiError::Internal)?;
    let state_hash = snapshot.state_hash.to_string();
    let stored_rules_version = session.rules_version();
    let initial_checkpoint =
        AuthoritativeCheckpoint::capture(&session, 0, spectator_snapshot.clone(), false)
            .and_then(|checkpoint| checkpoint.stored())
            .map_err(|_| PublicApiError::Internal)?;

    sqlx::query("DELETE FROM abu_matchmaking_queue WHERE account_id = ANY($1)")
        .bind(accounts.to_vec())
        .execute(&mut *transaction)
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
    sqlx::query(
        "INSERT INTO abu_matches \
         (match_id, status, seed, mod_hash, content_hash, engine_version, api_version, rules_version, \
          server_seq, spectator_server_seq, state_hash, snapshot, spectator_snapshot, replay, \
          checkpoint_seq, checkpoint_bytes, checkpoint_hash, checkpoint_state_hash, planning_deadline) \
         VALUES ($1, 'active', $2, $3, NULL, $4, $5, $6, 0, 0, $7, $8, $9, $10, \
                 $11, $12, $13, $14, now() + interval '35 seconds')",
    )
    .bind(match_id)
    .bind(seed.to_le_bytes().to_vec())
    .bind(session.mod_hash())
    .bind(engine_version())
    .bind(REPLAY_API_VERSION)
    .bind(&stored_rules_version)
    .bind(&state_hash)
    .bind(snapshot_json)
    .bind(spectator_json)
    .bind(replay)
    .bind(i64::try_from(initial_checkpoint.seq).map_err(|_| PublicApiError::Internal)?)
    .bind(initial_checkpoint.bytes.clone())
    .bind(&initial_checkpoint.hash)
    .bind(&initial_checkpoint.state_hash)
    .execute(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?;
    for (slot, account_id) in accounts.iter().enumerate() {
        sqlx::query(
            "INSERT INTO abu_match_participants (match_id, account_id, role, slot_id) \
             VALUES ($1, $2, 'player', $3)",
        )
        .bind(match_id)
        .bind(account_id)
        .bind(slot as i16)
        .execute(&mut *transaction)
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
    }
    transaction
        .commit()
        .await
        .map_err(|_| PublicApiError::Unavailable)?;

    let runtime = std::sync::Arc::new(PublicMatchRuntime::new(
        session,
        0,
        spectator_snapshot,
        false,
        Some(initial_checkpoint.seq),
    ));
    state.matches.write().await.insert(match_id, runtime);
    Ok(Json(QueueStatusBody {
        status: "matched",
        match_id: Some(match_id),
        player_id: accounts
            .iter()
            .position(|account_id| *account_id == account.account_id)
            .map(|slot| slot as i16),
        position: None,
    }))
}

async fn leave_queue(
    State(state): State<PublicServerState>,
    Extension(account): Extension<AccountContext>,
) -> Result<Json<QueueStatusBody>, PublicApiError> {
    sqlx::query("DELETE FROM abu_matchmaking_queue WHERE account_id = $1")
        .bind(account.account_id)
        .execute(&state.pool)
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
    Ok(Json(QueueStatusBody {
        status: "idle",
        match_id: None,
        player_id: None,
        position: None,
    }))
}

#[derive(Serialize)]
struct SignedMatchResultBody {
    key_id: String,
    public_key_hex: String,
    payload_hex: String,
    signature_hex: String,
}

async fn match_result(
    State(state): State<PublicServerState>,
    Path(match_id): Path<Uuid>,
    Extension(account): Extension<AccountContext>,
) -> Result<Response, PublicApiError> {
    let participant = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM abu_match_participants \
         WHERE match_id = $1 AND account_id = $2)",
    )
    .bind(match_id)
    .bind(account.account_id)
    .fetch_one(&state.pool)
    .await
    .map_err(|_| PublicApiError::Unavailable)?;
    if !participant {
        return Err(PublicApiError::Forbidden);
    }
    let row = sqlx::query(
        "SELECT status, result_payload, result_signature, result_key_id, result_public_key \
         FROM abu_matches WHERE match_id = $1",
    )
    .bind(match_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    .ok_or(PublicApiError::NotFound)?;
    let status: String = row
        .try_get("status")
        .map_err(|_| PublicApiError::Unavailable)?;
    if status != "finished" {
        return Err(PublicApiError::Conflict);
    }
    let payload: Vec<u8> = row
        .try_get("result_payload")
        .map_err(|_| PublicApiError::Unavailable)?;
    let signature: Vec<u8> = row
        .try_get("result_signature")
        .map_err(|_| PublicApiError::Unavailable)?;
    let key_id: String = row
        .try_get("result_key_id")
        .map_err(|_| PublicApiError::Unavailable)?;
    let public_key: Vec<u8> = row
        .try_get("result_public_key")
        .map_err(|_| PublicApiError::Unavailable)?;
    let body = SignedMatchResultBody {
        key_id,
        public_key_hex: super::hex_bytes(&public_key),
        payload_hex: super::hex_bytes(&payload),
        signature_hex: super::hex_bytes(&signature),
    };
    no_store(Json(body).into_response())
}

#[derive(Serialize)]
struct TicketBody {
    ticket: String,
    match_id: Uuid,
    role: &'static str,
    slot_id: i16,
    expires_in_seconds: u64,
    websocket_path: String,
}

async fn issue_player_ticket(
    State(state): State<PublicServerState>,
    Path(match_id): Path<Uuid>,
    Extension(account): Extension<AccountContext>,
    Extension(client_ip): Extension<ProxyClientIp>,
) -> Result<Response, PublicApiError> {
    let body = issue_ticket(&state, match_id, account.account_id, client_ip.0, "player").await?;
    no_store(Json(body).into_response())
}

async fn issue_spectator_ticket(
    State(state): State<PublicServerState>,
    Path(match_id): Path<Uuid>,
    Extension(account): Extension<AccountContext>,
    Extension(client_ip): Extension<ProxyClientIp>,
) -> Result<Response, PublicApiError> {
    let body = issue_ticket(
        &state,
        match_id,
        account.account_id,
        client_ip.0,
        "spectator",
    )
    .await?;
    no_store(Json(body).into_response())
}

async fn issue_ticket(
    state: &PublicServerState,
    match_id: Uuid,
    account_id: Uuid,
    client_ip: IpAddr,
    role: &'static str,
) -> Result<TicketBody, PublicApiError> {
    let action = if role == "player" {
        "ticket"
    } else {
        "spectator_ticket"
    };
    let (account_limit, ip_limit) = if role == "player" { (10, 40) } else { (4, 20) };
    reserve_rate_slots(
        state,
        account_id,
        client_ip,
        action,
        account_limit,
        ip_limit,
    )
    .await?;

    if role == "spectator" {
        let mut transaction = state
            .pool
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
        sqlx::query(
            "DELETE FROM abu_match_participants \
             WHERE match_id = $1 AND role = 'spectator' AND connected = FALSE \
               AND (reconnect_deadline IS NULL \
                    OR reconnect_deadline <= clock_timestamp())",
        )
        .bind(match_id)
        .execute(&mut *transaction)
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
        let spectator_slot_id = if let Some(existing_slot) = sqlx::query_scalar::<_, i16>(
            "SELECT slot_id FROM abu_match_participants \
             WHERE match_id = $1 AND account_id = $2 AND role = 'spectator'",
        )
        .bind(match_id)
        .bind(account_id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|_| PublicApiError::Unavailable)?
        {
            sqlx::query_scalar::<_, i16>(
                "UPDATE abu_match_participants \
                 SET reconnect_deadline = clock_timestamp() + \
                     ($3::double precision * interval '1 second') \
                 WHERE match_id = $1 AND account_id = $2 AND role = 'spectator' \
                   AND connected = FALSE AND reconnect_deadline > clock_timestamp() \
                 RETURNING slot_id",
            )
            .bind(match_id)
            .bind(account_id)
            .bind(super::SPECTATOR_RECONNECT_WINDOW_SECONDS)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(|_| PublicApiError::Unavailable)?
            .filter(|slot_id| *slot_id == existing_slot)
            .ok_or(PublicApiError::Conflict)?
        } else {
            let existing_role = sqlx::query_scalar::<_, String>(
                "SELECT role FROM abu_match_participants WHERE match_id = $1 AND account_id = $2",
            )
            .bind(match_id)
            .bind(account_id)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(|_| PublicApiError::Unavailable)?;
            if existing_role.is_some() {
                return Err(PublicApiError::Conflict);
            }
            let slots = sqlx::query_scalar::<_, i16>(
                "SELECT slot_id FROM abu_match_participants \
                 WHERE match_id = $1 AND role = 'spectator'",
            )
            .bind(match_id)
            .fetch_all(&mut *transaction)
            .await
            .map_err(|_| PublicApiError::Unavailable)?;
            let slot_id = (0_i16..2)
                .find(|slot| !slots.contains(slot))
                .ok_or(PublicApiError::Conflict)?;
            sqlx::query(
                "INSERT INTO abu_match_participants \
                     (match_id, account_id, role, slot_id, reconnect_deadline) \
                 VALUES ($1, $2, 'spectator', $3, clock_timestamp() + \
                     ($4::double precision * interval '1 second'))",
            )
            .bind(match_id)
            .bind(account_id)
            .bind(slot_id)
            .bind(super::SPECTATOR_RECONNECT_WINDOW_SECONDS)
            .execute(&mut *transaction)
            .await
            .map_err(|_| PublicApiError::Conflict)?;
            slot_id
        };
        let ticket = insert_ticket(
            &mut transaction,
            match_id,
            account_id,
            role,
            spectator_slot_id,
        )
        .await?;
        transaction
            .commit()
            .await
            .map_err(|_| PublicApiError::Unavailable)?;
        return Ok(ticket_body(match_id, role, spectator_slot_id, ticket));
    }

    let mut transaction = state
        .pool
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
    let participant = sqlx::query(
        "SELECT slot_id, connected, \
         CASE WHEN reconnect_deadline IS NULL THEN NULL \
              ELSE floor(EXTRACT(EPOCH FROM reconnect_deadline) * 1000000)::BIGINT END \
              AS reconnect_deadline_us, \
         floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::BIGINT AS now_us \
         FROM abu_match_participants \
         WHERE match_id = $1 AND account_id = $2 AND role = 'player' FOR UPDATE",
    )
    .bind(match_id)
    .bind(account_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    .ok_or(PublicApiError::Forbidden)?;
    let slot_id: i16 = participant
        .try_get("slot_id")
        .map_err(|_| PublicApiError::Unavailable)?;
    let connected: bool = participant
        .try_get("connected")
        .map_err(|_| PublicApiError::Unavailable)?;
    let reconnect_deadline_us: Option<i64> = participant
        .try_get("reconnect_deadline_us")
        .map_err(|_| PublicApiError::Unavailable)?;
    let now_us: i64 = participant
        .try_get("now_us")
        .map_err(|_| PublicApiError::Unavailable)?;
    if !can_accept_connection("player", connected, reconnect_deadline_us, now_us) {
        return Err(PublicApiError::Conflict);
    }
    let ticket = insert_ticket(&mut transaction, match_id, account_id, role, slot_id).await?;
    transaction
        .commit()
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
    Ok(ticket_body(match_id, role, slot_id, ticket))
}

#[cfg(test)]
pub(super) async fn issue_spectator_ticket_for_test(
    state: &PublicServerState,
    match_id: Uuid,
    account_id: Uuid,
    client_ip: IpAddr,
) -> Result<(i16, String), PublicApiError> {
    let body = issue_ticket(state, match_id, account_id, client_ip, "spectator").await?;
    Ok((body.slot_id, body.ticket))
}

async fn insert_ticket(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    match_id: Uuid,
    account_id: Uuid,
    role: &str,
    slot_id: i16,
) -> Result<String, PublicApiError> {
    sqlx::query(
        "UPDATE abu_ws_tickets SET consumed_at = now() \
         WHERE match_id = $1 AND account_id = $2 AND role = $3 \
           AND consumed_at IS NULL",
    )
    .bind(match_id)
    .bind(account_id)
    .bind(role)
    .execute(&mut **transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?;

    let ticket = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token_hash = sha2::Sha256::digest(ticket.as_bytes()).to_vec();
    let inserted = sqlx::query(
        "INSERT INTO abu_ws_tickets \
             (token_hash, match_id, account_id, role, slot_id, expires_at) \
         SELECT $1, $2, $3, $4, $5, clock_timestamp() + interval '30 seconds' \
         FROM abu_match_participants p \
         WHERE p.match_id = $2 AND p.account_id = $3 \
           AND p.role = $4 AND p.slot_id = $5 AND p.connected = FALSE \
           AND (($4 = 'spectator' AND p.reconnect_deadline > clock_timestamp()) \
                OR ($4 = 'player' AND (p.reconnect_deadline IS NULL \
                    OR p.reconnect_deadline > clock_timestamp())))",
    )
    .bind(token_hash)
    .bind(match_id)
    .bind(account_id)
    .bind(role)
    .bind(slot_id)
    .execute(&mut **transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?
    .rows_affected();
    if inserted != 1 {
        return Err(PublicApiError::Conflict);
    }
    Ok(ticket)
}

fn ticket_body(match_id: Uuid, role: &'static str, slot_id: i16, ticket: String) -> TicketBody {
    TicketBody {
        ticket,
        match_id,
        role,
        slot_id,
        expires_in_seconds: 30,
        websocket_path: format!("/v1/matches/{match_id}/ws"),
    }
}

fn no_store(mut response: Response) -> Result<Response, PublicApiError> {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, max-age=0"),
    );
    Ok(response)
}

async fn reserve_rate_slots(
    state: &PublicServerState,
    account_id: Uuid,
    client_ip: IpAddr,
    action: &str,
    account_limit: i64,
    ip_limit: i64,
) -> Result<(), PublicApiError> {
    let mut transaction = state
        .pool
        .begin()
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
    let account_requests = sqlx::query_scalar::<_, i64>(
        "INSERT INTO abu_api_rate_windows (account_id, action, window_started_at, requests) \
         VALUES ($1, $2, date_trunc('minute', now()), 1) \
         ON CONFLICT (account_id, action, window_started_at) \
         DO UPDATE SET requests = abu_api_rate_windows.requests + 1 \
         RETURNING requests",
    )
    .bind(account_id)
    .bind(action)
    .fetch_one(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?;
    let ip_requests = sqlx::query_scalar::<_, i64>(
        "INSERT INTO abu_ip_rate_windows (client_ip, action, window_started_at, requests) \
         VALUES ($1, $2, date_trunc('minute', now()), 1) \
         ON CONFLICT (client_ip, action, window_started_at) \
         DO UPDATE SET requests = abu_ip_rate_windows.requests + 1 \
         RETURNING requests",
    )
    .bind(client_ip.to_string())
    .bind(action)
    .fetch_one(&mut *transaction)
    .await
    .map_err(|_| PublicApiError::Unavailable)?;
    transaction
        .commit()
        .await
        .map_err(|_| PublicApiError::Unavailable)?;
    if account_requests > account_limit || ip_requests > ip_limit {
        return Err(PublicApiError::RateLimited);
    }
    Ok(())
}

fn spectator_safe_snapshot(snapshot: &MatchSnapshot) -> Result<MatchSnapshot, PublicApiError> {
    multiplayer_protocol::PublicMatchSnapshot::for_spectator(snapshot, 0)
        .map(|snapshot| snapshot.snapshot().clone())
        .map_err(|_| PublicApiError::Internal)
}
