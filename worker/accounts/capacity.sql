CREATE TABLE admission_capacity (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    day INTEGER NOT NULL CHECK (typeof(day) = 'integer' AND day BETWEEN 0 AND 9007199254740991),
    starts INTEGER NOT NULL CHECK (typeof(starts) = 'integer' AND starts BETWEEN 0 AND 9007199254740991),
    budget TEXT
);

INSERT INTO admission_capacity (id, day, starts, budget) VALUES (1, 0, 0, NULL);

ALTER TABLE seat_reservations ADD COLUMN start_host TEXT;
ALTER TABLE seat_reservations ADD COLUMN start_day INTEGER
    CHECK ((start_day IS NULL AND start_host IS NULL)
        OR (seat = 'B' AND start_host IS NOT NULL AND typeof(start_day) = 'integer'
            AND start_day BETWEEN 0 AND 9007199254740991));

CREATE TRIGGER count_admitted_start AFTER UPDATE OF start_day, start_host ON seat_reservations
WHEN NEW.start_day IS NOT NULL
    AND (OLD.start_day IS NOT NEW.start_day OR OLD.start_host IS NOT NEW.start_host)
BEGIN
    UPDATE admission_capacity
    SET starts = CASE WHEN day < NEW.start_day THEN 1 ELSE starts + 1 END,
        day = NEW.start_day
    WHERE id = 1 AND day <= NEW.start_day
        AND (day < NEW.start_day OR starts < 9007199254740991);
    SELECT CASE WHEN changes() != 1 THEN RAISE(ABORT, 'start accounting failed') END;
END;
