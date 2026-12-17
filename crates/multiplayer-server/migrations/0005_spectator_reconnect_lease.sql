ALTER TABLE abu_match_participants
    DROP CONSTRAINT abu_match_spectator_has_no_reconnect_deadline;

UPDATE abu_match_participants AS participant
SET reconnect_deadline = clock_timestamp() + interval '120 seconds'
FROM abu_matches AS m
WHERE m.match_id = participant.match_id
  AND m.status = 'active'
  AND participant.role = 'spectator'
  AND participant.connected = FALSE
  AND participant.reconnect_deadline IS NULL;
