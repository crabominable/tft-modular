ALTER TABLE abu_match_participants
    ADD COLUMN last_seen_at TIMESTAMPTZ;

ALTER TABLE abu_match_participants
    ADD CONSTRAINT abu_match_spectator_has_no_player_heartbeat
    CHECK (role = 'player' OR last_seen_at IS NULL);
