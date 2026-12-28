CREATE TABLE finished_notices (
    player_id TEXT PRIMARY KEY NOT NULL REFERENCES players (player_id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    reservation_id TEXT NOT NULL,
    seat TEXT NOT NULL CHECK (seat IN ('A', 'B')),
    ended_at INTEGER NOT NULL,
    result TEXT NOT NULL
);

CREATE TRIGGER release_finished AFTER INSERT ON finished_notices
BEGIN
    DELETE FROM seat_reservations
    WHERE player_id = NEW.player_id AND room_id = NEW.room_id
      AND reservation_id = NEW.reservation_id AND seat = NEW.seat;
    DELETE FROM invalid_notices WHERE player_id = NEW.player_id;
END;

-- 再読み込みで直近の無効試合より前の勝敗を表示しない。
CREATE TRIGGER forget_previous_finish AFTER INSERT ON invalid_notices
BEGIN
    DELETE FROM finished_notices WHERE player_id = NEW.player_id;
END;
