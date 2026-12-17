ALTER TABLE abu_matches
    ADD COLUMN checkpoint_seq BIGINT,
    ADD COLUMN checkpoint_bytes BYTEA,
    ADD COLUMN checkpoint_hash TEXT,
    ADD COLUMN checkpoint_state_hash TEXT,
    ADD CONSTRAINT abu_matches_checkpoint_complete
    CHECK (
        (checkpoint_seq IS NULL AND checkpoint_bytes IS NULL AND checkpoint_hash IS NULL AND checkpoint_state_hash IS NULL)
        OR
        (
            checkpoint_seq IS NOT NULL
            AND checkpoint_seq BETWEEN 0 AND server_seq
            AND checkpoint_bytes IS NOT NULL
            AND octet_length(checkpoint_bytes) BETWEEN 46 AND 8388608
            AND checkpoint_hash ~ '^[0-9a-f]{64}$'
            AND checkpoint_state_hash ~ '^(0|[1-9][0-9]{0,19})$'
        )
    );
