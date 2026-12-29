-- 初日は限定試遊からの移行後だけを計上する。再適用時は当日分も停止値も引き継ぐ。
CREATE TABLE IF NOT EXISTS beta_capacity (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    day INTEGER NOT NULL CHECK (typeof(day) = 'integer' AND day >= 0),
    guest_count INTEGER NOT NULL CHECK (typeof(guest_count) = 'integer' AND guest_count BETWEEN 0 AND 50),
    room_count INTEGER NOT NULL CHECK (typeof(room_count) = 'integer' AND room_count BETWEEN 0 AND 100),
    guest_limit INTEGER NOT NULL CHECK (typeof(guest_limit) = 'integer' AND guest_limit BETWEEN 0 AND 50),
    room_limit INTEGER NOT NULL CHECK (typeof(room_limit) = 'integer' AND room_limit BETWEEN 0 AND 100)
);

INSERT INTO beta_capacity (id, day, guest_count, room_count, guest_limit, room_limit)
SELECT 1, unixepoch() / 86400, 0, 0, 50, 100
WHERE NOT EXISTS (SELECT 1 FROM beta_capacity);

CREATE TRIGGER IF NOT EXISTS beta_capacity_no_delete
BEFORE DELETE ON beta_capacity
BEGIN
    SELECT RAISE(ABORT, 'beta capacity cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS beta_capacity_no_replace
BEFORE INSERT ON beta_capacity WHEN EXISTS (SELECT 1 FROM beta_capacity)
BEGIN
    SELECT RAISE(ABORT, 'beta capacity already exists');
END;

CREATE TRIGGER IF NOT EXISTS beta_capacity_monotonic
BEFORE UPDATE ON beta_capacity
WHEN NEW.day < OLD.day
    OR (NEW.day = OLD.day AND (NEW.guest_count < OLD.guest_count OR NEW.room_count < OLD.room_count))
    OR (NEW.day > OLD.day AND NEW.day IS NOT unixepoch() / 86400)
BEGIN
    SELECT RAISE(ABORT, 'beta capacity cannot be reset');
END;

CREATE TRIGGER IF NOT EXISTS beta_count_guest
INSTEAD OF INSERT ON new_guests
BEGIN
    UPDATE beta_capacity
    SET guest_count = CASE WHEN day < unixepoch() / 86400 THEN 1 ELSE guest_count + 1 END,
        room_count = CASE WHEN day < unixepoch() / 86400 THEN 0 ELSE room_count END,
        day = unixepoch() / 86400
    WHERE id = 1 AND unixepoch() >= 0 AND unixepoch() / 86400 >= day AND guest_limit > 0
        AND (day < unixepoch() / 86400 OR guest_count < guest_limit);
    SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'guest capacity reached') END;
END;

CREATE TRIGGER IF NOT EXISTS beta_count_room
AFTER INSERT ON seat_reservations WHEN NEW.seat = 'A' AND NEW.rematch_of IS NULL
BEGIN
    UPDATE beta_capacity
    SET guest_count = CASE WHEN day < unixepoch() / 86400 THEN 0 ELSE guest_count END,
        room_count = CASE WHEN day < unixepoch() / 86400 THEN 1 ELSE room_count + 1 END,
        day = unixepoch() / 86400
    WHERE id = 1 AND unixepoch() >= 0 AND unixepoch() / 86400 >= day AND room_limit > 0
        AND (day < unixepoch() / 86400 OR room_count < room_limit);
    SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'room capacity reached') END;
END;
