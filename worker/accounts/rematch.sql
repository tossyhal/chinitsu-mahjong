CREATE TABLE rematch_offers (
    room_id TEXT PRIMARY KEY NOT NULL,
    player_a TEXT NOT NULL UNIQUE REFERENCES players (player_id) ON DELETE CASCADE,
    player_b TEXT NOT NULL UNIQUE REFERENCES players (player_id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('deathmatch', 'east', 'half')),
    expires_at INTEGER NOT NULL,
    consent_session TEXT REFERENCES sessions (session_id) ON DELETE SET NULL,
    CHECK (player_a <> player_b)
);
CREATE INDEX rematch_expiry ON rematch_offers (expires_at);
CREATE INDEX rematch_session ON rematch_offers (consent_session);
CREATE INDEX finished_room ON finished_notices (room_id, seat);
ALTER TABLE seat_reservations ADD COLUMN rematch_of TEXT;

-- 2人目の終了通知と席解放が揃う時点。判定から通知までの障害時間は含めない。
CREATE TRIGGER open_rematch BEFORE DELETE ON seat_reservations
WHEN EXISTS (SELECT 1 FROM finished_notices WHERE player_id = OLD.player_id
    AND room_id = OLD.room_id AND reservation_id = OLD.reservation_id AND seat = OLD.seat)
BEGIN
    INSERT INTO rematch_offers (room_id, player_a, player_b, mode, expires_at)
    SELECT OLD.room_id, a.player_id, b.player_id, OLD.mode,
           CAST(round(unixepoch('subsec') * 1000) AS INTEGER) + 60000
    FROM finished_notices a JOIN finished_notices b ON b.room_id = a.room_id
    WHERE a.room_id = OLD.room_id AND a.seat = 'A' AND b.seat = 'B';
END;

CREATE TRIGGER close_rematch AFTER INSERT ON seat_reservations
BEGIN
    DELETE FROM rematch_offers WHERE player_a = NEW.player_id OR player_b = NEW.player_id;
END;

-- 同意は片方だけ保持する。2人目ならその書き込み自体で予約と開始枠を確定する。
CREATE VIEW rematch_requests (
    previous_room, session_id, paired, player_a, player_b, mode,
    room_id, reservation_a, reservation_b, start_day
) AS SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE 0;

CREATE TRIGGER wait_rematch INSTEAD OF INSERT ON rematch_requests WHEN NEW.paired = 0
BEGIN
    UPDATE rematch_offers SET consent_session = NEW.session_id
    WHERE room_id = NEW.previous_room AND consent_session IS NOT NEW.session_id;
END;

CREATE TRIGGER start_rematch INSTEAD OF INSERT ON rematch_requests WHEN NEW.paired = 1
BEGIN
    -- A席には旧スキーマ上必須だが、招待のハッシュ長・6桁コードのどちらにも一致しない。
    INSERT INTO seat_reservations (room_id, reservation_id, player_id, seat, expires_at,
                                   confirmed, token_hash, code, mode, rematch_of)
    VALUES (NEW.room_id, NEW.reservation_a, NEW.player_a, 'A', 0, 1,
            CAST('rematch:' || NEW.room_id AS BLOB), 'rematch:' || NEW.room_id, NEW.mode, NEW.previous_room),
           (NEW.room_id, NEW.reservation_b, NEW.player_b, 'B', 0, 1,
            NULL, NULL, NEW.mode, NEW.previous_room);
    SELECT CASE WHEN changes() <> 2 THEN RAISE(ABORT, 'missing rematch seats') END;
    UPDATE seat_reservations SET start_host = NEW.reservation_a, start_day = NEW.start_day
    WHERE room_id = NEW.room_id AND seat = 'B';
    SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'missing rematch start') END;
END;
