ALTER TABLE abu_match_participants
    ADD COLUMN reconnect_deadline TIMESTAMPTZ;

ALTER TABLE abu_match_participants
    ADD CONSTRAINT abu_match_spectator_has_no_reconnect_deadline
    CHECK (role = 'player' OR reconnect_deadline IS NULL);
