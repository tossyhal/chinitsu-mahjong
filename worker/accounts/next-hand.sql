ALTER TABLE admission_capacity ADD COLUMN next_hand_day INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(next_hand_day) = 'integer' AND next_hand_day BETWEEN 0 AND 9007199254740991);
ALTER TABLE admission_capacity ADD COLUMN next_hands INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(next_hands) = 'integer' AND next_hands BETWEEN 0 AND 9007199254740991);

ALTER TABLE seat_reservations ADD COLUMN interval_host TEXT;
ALTER TABLE seat_reservations ADD COLUMN interval_id INTEGER
    CHECK (interval_id IS NULL OR (seat = 'B' AND typeof(interval_id) = 'integer'
        AND interval_id BETWEEN 1 AND 9007199254740991));
ALTER TABLE seat_reservations ADD COLUMN interval_day INTEGER
    CHECK ((interval_day IS NULL AND interval_id IS NULL AND interval_host IS NULL)
        OR (seat = 'B' AND interval_id IS NOT NULL AND interval_host IS NOT NULL
            AND typeof(interval_day) = 'integer' AND interval_day BETWEEN 0 AND 9007199254740991));

CREATE TRIGGER count_next_hand AFTER UPDATE OF interval_id, interval_host ON seat_reservations
WHEN NEW.interval_id IS NOT NULL
    AND (OLD.interval_id IS NOT NEW.interval_id OR OLD.interval_host IS NOT NEW.interval_host)
BEGIN
    UPDATE admission_capacity
    SET next_hands = CASE WHEN next_hand_day < NEW.interval_day THEN 1 ELSE next_hands + 1 END,
        next_hand_day = NEW.interval_day
    WHERE id = 1 AND day <= NEW.interval_day AND next_hand_day <= NEW.interval_day
        AND (next_hand_day < NEW.interval_day OR next_hands < 9007199254740991);
    SELECT CASE WHEN changes() != 1 THEN RAISE(ABORT, 'next hand accounting failed') END;
END;
