CREATE TABLE abu_accounts (
    account_id UUID PRIMARY KEY,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    disabled_at TIMESTAMPTZ,
    UNIQUE (issuer, subject)
);

CREATE TABLE abu_matchmaking_queue (
    account_id UUID PRIMARY KEY REFERENCES abu_accounts(account_id) ON DELETE CASCADE,
    queued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    region TEXT NOT NULL DEFAULT 'global'
);

CREATE INDEX abu_matchmaking_queue_order_idx
    ON abu_matchmaking_queue (region, queued_at, account_id);

CREATE TABLE abu_matches (
    match_id UUID PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('active', 'finished', 'aborted')),
    seed BYTEA NOT NULL CHECK (octet_length(seed) = 8),
    mod_hash CHAR(64) NOT NULL,
    content_hash CHAR(64),
    engine_version TEXT NOT NULL,
    api_version TEXT NOT NULL,
    rules_version TEXT NOT NULL,
    server_seq BIGINT NOT NULL DEFAULT 0 CHECK (server_seq >= 0),
    spectator_server_seq BIGINT NOT NULL DEFAULT 0 CHECK (spectator_server_seq >= 0),
    state_hash TEXT NOT NULL,
    snapshot JSONB NOT NULL,
    spectator_snapshot JSONB NOT NULL,
    replay JSONB NOT NULL,
    result_payload BYTEA,
    result_signature BYTEA,
    result_key_id TEXT,
    result_public_key BYTEA,
    planning_deadline TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

ALTER TABLE abu_matches
    ADD CONSTRAINT abu_match_signed_result_complete
    CHECK (
        (result_payload IS NULL AND result_signature IS NULL AND result_key_id IS NULL AND result_public_key IS NULL)
        OR
        (result_payload IS NOT NULL AND result_signature IS NOT NULL AND result_key_id IS NOT NULL AND result_public_key IS NOT NULL)
    );

CREATE INDEX abu_matches_status_updated_idx
    ON abu_matches (status, updated_at);

CREATE TABLE abu_match_participants (
    match_id UUID NOT NULL REFERENCES abu_matches(match_id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES abu_accounts(account_id) ON DELETE RESTRICT,
    role TEXT NOT NULL CHECK (role IN ('player', 'spectator')),
    slot_id SMALLINT NOT NULL,
    connected BOOLEAN NOT NULL DEFAULT FALSE,
    connection_id UUID,
    ticket_expires_at TIMESTAMPTZ,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (match_id, role, slot_id),
    UNIQUE (match_id, account_id),
    UNIQUE (match_id, role, slot_id, account_id),
    CHECK (
        (role = 'player' AND slot_id BETWEEN 0 AND 7)
        OR (role = 'spectator' AND slot_id BETWEEN 0 AND 1)
    ),
    CHECK ((connected AND connection_id IS NOT NULL) OR (NOT connected AND connection_id IS NULL))
);

CREATE INDEX abu_match_participants_account_idx
    ON abu_match_participants (account_id, joined_at DESC);

CREATE TABLE abu_match_commands (
    match_id UUID NOT NULL,
    server_seq BIGINT NOT NULL CHECK (server_seq > 0),
    account_id UUID NOT NULL,
    player_id SMALLINT NOT NULL CHECK (player_id BETWEEN 0 AND 7),
    role TEXT NOT NULL DEFAULT 'player' CHECK (role = 'player'),
    command_id TEXT NOT NULL,
    command JSONB NOT NULL,
    events JSONB NOT NULL,
    state_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (match_id, server_seq),
    UNIQUE (match_id, account_id, command_id),
    FOREIGN KEY (match_id, role, player_id, account_id)
        REFERENCES abu_match_participants(match_id, role, slot_id, account_id)
        ON DELETE CASCADE
);

CREATE INDEX abu_match_commands_account_idx
    ON abu_match_commands (match_id, account_id, command_id);

CREATE TABLE abu_ws_tickets (
    token_hash BYTEA PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    match_id UUID NOT NULL,
    account_id UUID NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('player', 'spectator')),
    slot_id SMALLINT NOT NULL,
    issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    FOREIGN KEY (match_id, role, slot_id, account_id)
        REFERENCES abu_match_participants(match_id, role, slot_id, account_id)
        ON DELETE CASCADE
);

CREATE INDEX abu_ws_tickets_expiry_idx
    ON abu_ws_tickets (expires_at)
    WHERE consumed_at IS NULL;

CREATE INDEX abu_ws_tickets_account_issued_idx
    ON abu_ws_tickets (account_id, issued_at DESC);

CREATE TABLE abu_api_rate_windows (
    account_id UUID NOT NULL REFERENCES abu_accounts(account_id) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK (action IN ('api', 'queue', 'ticket', 'spectator_ticket')),
    window_started_at TIMESTAMPTZ NOT NULL,
    requests BIGINT NOT NULL CHECK (requests > 0),
    PRIMARY KEY (account_id, action, window_started_at)
);

CREATE INDEX abu_api_rate_windows_expiry_idx
    ON abu_api_rate_windows (window_started_at);

CREATE TABLE abu_ip_rate_windows (
    client_ip TEXT NOT NULL CHECK (length(client_ip) BETWEEN 3 AND 45),
    action TEXT NOT NULL CHECK (action IN ('ingress', 'queue', 'ticket', 'spectator_ticket')),
    window_started_at TIMESTAMPTZ NOT NULL,
    requests BIGINT NOT NULL CHECK (requests > 0),
    PRIMARY KEY (client_ip, action, window_started_at)
);

CREATE INDEX abu_ip_rate_windows_expiry_idx
    ON abu_ip_rate_windows (window_started_at);
